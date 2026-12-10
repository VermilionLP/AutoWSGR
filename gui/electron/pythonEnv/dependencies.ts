/**
 * GUI Python 运行时必须可导入的模块。
 * 与 scripts/prepare-backend.js 的 GUI_EXTRA_REQUIREMENTS 保持一致。
 */
export const PYTHON_DEPENDENCY_SPECS = Object.freeze([
  {
    key: 'uvicorn',
    importName: 'uvicorn',
    packageName: 'uvicorn',
  },
  {
    key: 'fastapi',
    importName: 'fastapi',
    packageName: 'fastapi',
  },
  {
    key: 'scipy',
    importName: 'scipy._lib',
    packageName: 'scipy',
  },
  {
    key: 'requests',
    importName: 'requests',
    packageName: 'requests',
  },
  {
    key: 'beautifulSoup',
    importName: 'bs4',
    packageName: 'beautifulsoup4',
  },
  {
    key: 'maafw',
    importName: 'maa',
    packageName: 'maafw>=5.12.3,<6.0',
  },
  {
    key: 'cffi',
    importName: '_cffi_backend',
    packageName: 'cffi>=1.17,<3',
  },
  {
    key: 'rendercanvas',
    importName: 'rendercanvas',
    packageName: 'rendercanvas>=2.4,<3',
  },
  {
    key: 'wgpu',
    importName: 'wgpu.backends.wgpu_native',
    packageName: 'wgpu==0.32.0',
  },
] as const);
