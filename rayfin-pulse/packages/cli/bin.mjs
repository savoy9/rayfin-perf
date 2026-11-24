#!/usr/bin/env node
import { cli } from './cli.mjs';
await cli(process.argv.slice(2));
