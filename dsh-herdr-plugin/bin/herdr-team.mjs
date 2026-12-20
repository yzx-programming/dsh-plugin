#!/usr/bin/env node
// Thin executable wrapper for lib/team-cli.js.
import { HerdrCli } from '../lib/cli.js';
import { ServerManager } from '../lib/server.js';
import { runTeamCli } from '../lib/team-cli.js';
import { createBoardService } from '../lib/board.js';

const cli = new HerdrCli({ logger: console });
const server = new ServerManager(cli, { logger: console });
const code = await runTeamCli(process.argv.slice(2), { cli, server, boards: createBoardService() });
process.exitCode = code;
