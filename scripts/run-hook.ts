import { runHook } from '../src/hook.ts';

runHook(process.argv[2]).catch(error => {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
  process.exitCode = 1;
});
