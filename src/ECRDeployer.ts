import {
  BatchGetImageCommand,
  ECRClient,
  ECRClientConfig,
  PutImageCommand,
} from '@aws-sdk/client-ecr'
import { spawn } from 'promisify-child-process'
import fs from 'fs/promises'
import path from 'path'
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts'
import { once } from './once.ts'
import loginToECR from './loginToECR.ts'
import os from 'os'
import ecrImageExists from './ecrImageExists.ts'

const normalizeArch = {
  arm64: 'arm64',
  arm: 'arm',
  'arm/v6': 'arm/v6',
  'arm/v7': 'arm/v7',
  '386': '386',
  amd64: 'amd64',
  aarch64: 'arm64',
  armhf: 'arm',
  armel: 'arm/v6',
  i386: '386',
  x86_64: 'amd64',
  'x86-64': 'amd64',
  x64: 'amd64',
  x32: '386',
} as const

export interface ECRDeployerOptions {
  awsConfig?: ECRClientConfig
  /**
   * {@link ECRDeployer#release} will only add a version tag if the current git branch
   * is one of these branches (defaults to `['master', 'main', 'release', 'beta']`)
   */
  releaseBranches?: string[]
  /**
   * The name of the ECR repository
   */
  repositoryName: string
  /**
   * If given, add architecture tags to individual images.
   */
  architectures?: (keyof typeof normalizeArch)[]
  /**
   * Options for {@link ECRDeployer#build}.  If a custom function is given,
   * it will be called instead of running `docker build`.
   */
  build?:
    | (BuildOptions & { args?: string[] })
    | ((options: {
        /**
         * The tag to apply to the local docker image
         */
        tag: string
      }) => Promise<void>)
}

/**
 * Options for {@link ECRDeployer#build}
 */
export interface BuildOptions {
  /**
   * the path to build (defaults to `.`)
   */
  path?: string
  /**
   * If `true`, doesn't pass `--build-arg NPM_TOKEN=...`
   */
  noNpmTokenArg?: boolean
}

/**
 * Class that implements our conventional process for deploying docker images to ECR.
 *
 * The CI build step should build and push the docker image if necessary; you can use
 * {@link buildAndPushIfNecessary}.   If you need to customize the build you can pass
 * options or even a custom function in {@link ECRDeployerOptions.build}, or you can
 * even call {@link isPushed}, {@link build}, {@link push}, and {@link getNpmToken}
 * yourself.
 *
 * The CI release step should call {@link release} to add tags for the git branch and
 * the `version` in your `package.json`.
 *
 * You may use the `OVERRIDE_ECR_BRANCH_TAG` and `OVERRIDE_ECR_VERSION_TAG` environment
 * variables to force specific tags for the branch and version.
 */
export class ECRDeployer {
  options: ECRDeployerOptions

  constructor(options: ECRDeployerOptions) {
    this.options = {
      ...options,
      architectures: options.architectures?.map((arch) => normalizeArch[arch]),
    }
  }

  async getBranch() {
    return (
      process.env.OVERRIDE_ECR_BRANCH_TAG ||
      (
        await spawn('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
          encoding: 'utf8',
        })
      ).stdout.trim()
    )
  }

  async getCommitHash() {
    return (
      await spawn('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' })
    ).stdout.trim()
  }

  private getAWSAccountId = once(async () => {
    const sts = new STSClient(this.options.awsConfig || {})
    const { Account } = await sts.send(new GetCallerIdentityCommand())
    if (!Account) throw new Error(`failed to get AWS account id`)
    return Account
  })

  private async getRegion() {
    const ecr = new ECRClient(this.options.awsConfig || {})
    const region = await ecr.config.region()
    if (!region) {
      throw new Error(`Couldn't get AWS region.  Provide the AWS region by either:
- Setting the AWS_REGION environment variable
- Putting the region in your ~/.aws/config and setting AWS_SDK_LOAD_CONFIG=true
`)
    }
    return region
  }

  public async getECRHost() {
    return `${await this.getAWSAccountId()}.dkr.ecr.${await this.getRegion()}.amazonaws.com`
  }

  public async getImageId(tag: string) {
    return `${await this.getECRHost()}/${this.options.repositoryName}:${tag}`
  }

  private async getProjectPackageJson() {
    const { findUp } = await import('find-up')

    const file = await findUp(async (dir) =>
      (
        !/\/node_modules\//.test(path.posix.normalize(dir)) &&
        (await fs.stat(path.join(dir, 'package.json')).then(
          (s) => s.isFile(),
          () => false
        ))
      ) ?
        path.join(dir, 'package.json')
      : undefined
    )
    if (!file) {
      throw new Error(`failed to find enclosing project package.json`)
    }
    return { file, contents: JSON.parse(await fs.readFile(file, 'utf8')) }
  }

  async getLocalDockerTag() {
    return (await this.getDockerTags()).commitHash
  }

  async build(options?: BuildOptions): Promise<void>
  async build(args: string[], options?: BuildOptions): Promise<void>
  async build(
    args?: string[] | BuildOptions,
    options?: BuildOptions
  ): Promise<void> {
    if (!Array.isArray(args)) {
      options = args
      args = []
    }
    const buildOptions = this.options.build

    const tag = await this.getLocalDockerTag()
    if (typeof buildOptions === 'function') {
      await buildOptions({ tag })
      return
    }

    const context = options?.path ?? buildOptions?.path ?? '.'
    const dockerfile = path.resolve(context, 'Dockerfile')

    const dockerfileContent = await fs.readFile(dockerfile, 'utf8')
    const hasNpmrcSecret = dockerfileContent.includes(
      '--mount=type=secret,id=npmrc'
    )
    const hasNpmTokenArg = /^\s*ARG\s*NPM_TOKEN\s*$/m.test(dockerfileContent)

    const npmToken =
      (
        hasNpmTokenArg &&
        !options?.noNpmTokenArg &&
        !buildOptions?.noNpmTokenArg
      ) ?
        await this.getNpmToken()
      : undefined

    await spawn(
      'docker',
      [
        'build',
        options?.path ?? buildOptions?.path ?? '.',
        ...(npmToken ?
          ['--build-arg', `NPM_TOKEN=${await this.getNpmToken()}`]
        : []),
        ...(hasNpmrcSecret ?
          ['--secret', `id=npmrc,src=${path.join(os.homedir(), '.npmrc')}`]
        : []),
        '--tag',
        tag,
        ...(buildOptions?.args || []),
        ...args,
      ],
      { stdio: 'inherit' }
    )
  }

  async isPushed() {
    const [ecrHost, tags] = await Promise.all([
      this.getECRHost(),
      this.getDockerTags(),
    ])
    const { awsConfig } = this.options

    return await ecrImageExists({
      awsConfig,
      imageUri: `${ecrHost}/${tags.commitHash}`,
    })
  }

  async buildAndPushIfNecessary() {
    const { awsConfig } = this.options
    await loginToECR({ awsConfig })
    if (await this.isPushed()) return
    await this.build()
    await this.push()
  }

  async getDockerTags(options?: { noArch?: boolean }): Promise<{
    latest: string
    branch: string
    commitHash: string
    version?: string
  }> {
    const [commitHash, branch, packageJson] = await Promise.all([
      this.getCommitHash(),
      this.getBranch(),
      this.getProjectPackageJson(),
    ])
    const base = this.options.repositoryName
    const result: {
      latest: string
      branch: string
      commitHash: string
      version?: string
    } = {
      latest: base,
      branch: `${base}:${branch}`,
      commitHash: `${base}:${commitHash}`,
    }
    const { releaseBranches = ['master', 'main', 'release', 'beta'] } =
      this.options
    if (releaseBranches.includes(branch)) {
      const version =
        process.env.OVERRIDE_ECR_VERSION_TAG || packageJson.contents.version
      if (typeof version !== 'string') {
        throw new Error(
          `failed to get version from ${path.relative(process.cwd(), packageJson.file)}`
        )
      }
      result.version = `${base}:${version}`
    }
    const { architectures } = this.options
    if (architectures && !options?.noArch) {
      const normArch =
        process.arch in normalizeArch ?
          normalizeArch[process.arch as keyof typeof normalizeArch]
        : null
      if (!normArch || !architectures.includes(normArch)) {
        throw new Error(
          `process.arch (${process.arch}) is missing from ECRDeployer options.architectures`
        )
      }
      for (const key of Object.keys(result) as (keyof typeof result)[]) {
        if (result[key]) result[key] += `-${normArch}`
      }
    }
    return result
  }

  async push() {
    const { awsConfig } = this.options
    const [ecrHost, { commitHash }] = await Promise.all([
      this.getECRHost(),
      this.getDockerTags(),
      loginToECR({ awsConfig }),
    ])
    try {
      await spawn('docker', ['tag', commitHash, `${ecrHost}/${commitHash}`], {
        stdio: 'inherit',
      })
    } catch {
      await spawn(
        'docker',
        ['tag', '-f', commitHash, `${ecrHost}/${commitHash}`],
        { stdio: 'inherit' }
      )
    }
    await spawn('docker', ['push', `${ecrHost}/${commitHash}`], {
      stdio: 'inherit',
    })
  }

  async pushManifest() {
    const { awsConfig, architectures } = this.options
    if (!architectures) {
      throw new Error(`pushManifest requires options.architectures`)
    }
    const [ecrHost, { commitHash }] = await Promise.all([
      this.getECRHost(),
      this.getDockerTags({ noArch: true }),
      loginToECR({ awsConfig }),
    ])
    // The per-arch tags may themselves be image indexes (e.g. when BuildKit adds
    // provenance attestations), which `docker manifest create` rejects with
    // "is a manifest list".  `imagetools create` accepts them, and also pushes.
    await spawn(
      'docker',
      [
        'buildx',
        'imagetools',
        'create',
        '--tag',
        `${ecrHost}/${commitHash}`,
        ...architectures.map((arch) => `${ecrHost}/${commitHash}-${arch}`),
      ],
      { stdio: 'inherit' }
    )
  }

  async release() {
    const [commitHash, ecrHost, tags] = await Promise.all([
      this.getCommitHash(),
      this.getECRHost(),
      this.getDockerTags({ noArch: true }),
    ])
    const ecr = new ECRClient()

    const { repositoryName, architectures } = this.options

    for (const arch of [...(architectures || []), null]) {
      const suffix = arch ? `-${arch}` : ''
      const { images: [image] = [] } = await ecr.send(
        new BatchGetImageCommand({
          repositoryName,
          imageIds: [{ imageTag: commitHash + suffix }],
        })
      )

      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      const imageManifest = image?.imageManifest

      if (!imageManifest) {
        throw new Error(
          `failed to get image manifest for ${repositoryName}:${commitHash + suffix}`
        )
      }

      if (imageManifest) {
        // add other tags to ECR
        for (const key of Object.keys(tags) as (keyof typeof tags)[]) {
          if (key === 'latest' || key === 'commitHash') continue
          let tag = tags[key]?.replace(/^[^:]+:?/, '')
          if (!tag) continue
          tag += suffix
          // eslint-disable-next-line no-console
          console.error(`Adding tag ${ecrHost}/${repositoryName}:${tag}`)
          try {
            await ecr.send(
              new PutImageCommand({
                repositoryName,
                imageManifest,
                imageTag: tag,
              })
            )
          } catch (error) {
            if (
              error instanceof Object &&
              'code' in error &&
              error.code !== 'ImageAlreadyExistsException'
            ) {
              throw error
            }
          }
        }
      }
    }
  }

  async getNpmToken(env = process.env) {
    const { NPM_TOKEN } = env
    if (NPM_TOKEN) return NPM_TOKEN
    try {
      const homedir = os.homedir()
      const npmrc = await fs.readFile(`${homedir}/.npmrc`, 'utf8')
      const match = /registry\.npmjs\.org\/:_authToken=(.+)/.exec(npmrc)
      if (match) return match[1]
    } catch {
      // ignore
    }
    throw new Error('Missing process.env.NPM_TOKEN or entry in ~/.npmrc')
  }
}
