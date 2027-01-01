export default {
  testEnvironment: 'node',
  coverageDirectory: 'coverage',
  collectCoverageFrom: ['src/**/*.js', '!src/server.js'],
  testMatch: ['**/__tests__/**/*.test.js'],
  maxWorkers: 1, // the files share one test database
  transform: {},
  setupFiles: ['<rootDir>/jest.setup.js'],
  testTimeout: 20000,
};
