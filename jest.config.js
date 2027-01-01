export default {
  testEnvironment: 'node',
  coverageDirectory: 'coverage',
  collectCoverageFrom: ['src/**/*.js', '!src/server.js'],
  // The remaining folders under __tests__ cover template modules that still need MongoDB. See docs/PORTING.md.
  testMatch: ['**/__tests__/api/**/*.test.js'],
  maxWorkers: 1, // the files share one test database
  transform: {},
  setupFiles: ['<rootDir>/jest.setup.js'],
  testTimeout: 20000,
};
