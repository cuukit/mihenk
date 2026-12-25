import { afterAll } from 'vitest';
import { removeRunParent } from '../../src/util/private.js';
import { endWithRunner } from './orphan.js';

endWithRunner();

// A test worker ends without the process 'exit' event Mihenk sweeps on, so the run's parent folder goes here.
afterAll(() => removeRunParent());
