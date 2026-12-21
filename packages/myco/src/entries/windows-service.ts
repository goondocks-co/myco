/** First dependency of each Windows entry, before native registration or CLI imports. */
if (process.argv[2] === 'service-run') {
  if (process.argv.length === 4 && process.argv[3] === '--check') {
    process.stdout.write('service-run\n');
    process.exit(0);
  }
  try {
    (await import('../runtime/service-run.js')).enterService(process.argv.slice(3));
  } catch (error) {
    process.stderr.write('myco: ' + String(error) + '\n');
    process.exit(1);
  }
}
export {};
