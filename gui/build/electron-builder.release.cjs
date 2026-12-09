const fs = require('node:fs');
const path = require('node:path');
const packageMetadata = require('../package.json');

/** 内置后端的 PyTorch 构建（cpu / cu132 …），由 prepare-backend 写入清单。 */
function bundledTorchVariant() {
  try {
    const manifest = JSON.parse(fs.readFileSync(
      path.join(__dirname, '..', 'python', 'site-packages', '.autowsgr-bundle.json'),
      'utf8',
    ));
    return typeof manifest.torch_variant === 'string' ? manifest.torch_variant : 'cpu';
  } catch {
    return 'cpu';
  }
}

const base = packageMetadata.build;
const version = process.env.AUTOWSGR_RELEASE_VERSION
  || packageMetadata.version;
const channel = /^\d+\.\d+\.\d+$/.test(version)
  ? 'latest'
  : /^\d+\.\d+\.\d+-alpha(?:\.\d+)?$/.test(version)
    ? 'alpha'
    : null;

if (!channel) {
  throw new Error(
    `Release version ${version} must be X.Y.Z or X.Y.Z-alpha[.N]`,
  );
}

const torchVariant = bundledTorchVariant();
const cuda = torchVariant !== 'cpu';
// CUDA 版单独命名并输出到独立目录，不覆盖普通安装包。
const flavorSuffix = cuda ? '-cuda' : '';

// CUDA 版程序解压后约 4 GB、压缩后超过 2 GB，超出 NSIS 安装包的上限
// （makensis: failed creating mmap），因此改为输出免安装 zip，解压即可运行。
const cudaPortable = cuda
  ? {
      win: {
        ...base.win,
        target: [{ target: 'zip', arch: ['x64'] }],
        artifactName: '${productName}-${version}-cuda-portable.${ext}',
      },
    }
  : {};

module.exports = {
  ...base,
  ...cudaPortable,
  extraMetadata: {
    version,
  },
  directories: {
    ...base.directories,
    output: `release/${channel}${flavorSuffix}`,
  },
  publish: {
    ...base.publish,
    channel,
  },
  nsis: {
    ...base.nsis,
    include: 'build/installer.nsh',
    artifactName: `\${productName}-Setup-\${version}${flavorSuffix}.\${ext}`,
  },
};
