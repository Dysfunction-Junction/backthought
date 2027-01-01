#!/usr/bin/env node
// The program that talks to an account provider (A-82). It takes no option from here: see `run.ts`.
import { run } from '../dist/run.js';

process.exitCode = await run();
