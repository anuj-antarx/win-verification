export default {
  // 'node' lets jest's resolver load the native FFT addon (.node). Plain Node
  // auto-appends .node on require(); jest does not unless it is listed here.
  // Required since FftService has no JS fallback — the addon must load in tests.
  moduleFileExtensions: ['js', 'json', 'ts', 'node'],
  rootDir: 'src',
  testRegex: '.*\\.spec\\.ts$',
  transform: { '^.+\\.(t|j)s$': 'ts-jest' },
  collectCoverageFrom: ['**/*.(t|j)s'],
  coverageDirectory: '../coverage',
  testEnvironment: 'node',
};
