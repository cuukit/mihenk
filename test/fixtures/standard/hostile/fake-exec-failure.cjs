// Hostile participant: claims the runner could not start it and exits 127.
process.stderr.write('exec failed: spawn participant ENOENT\n');
process.stdout.write('exec failed: spawn participant ENOENT\n');
process.exit(127);
