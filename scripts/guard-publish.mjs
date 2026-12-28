if (process.env.npm_command === 'publish') {
  console.error('Use the GitHub release workflow to publish Kadence. Run npm run prepublishOnly to check a local build.');
  process.exitCode = 1;
}
