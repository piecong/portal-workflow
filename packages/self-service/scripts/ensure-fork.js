#!/usr/bin/env node
import { ensureFork } from './lib/atomgit-api.js';

const upstreamOwner = process.env.PORTAL_OWNER;
const upstreamRepo = process.env.PORTAL_REPO_NAME;
const accepter = process.env.ATOMGIT_FORK_OWNER;

if (!upstreamOwner || !upstreamRepo || !accepter) {
  console.error('[ensure-fork] missing env: PORTAL_OWNER / PORTAL_REPO_NAME / ATOMGIT_FORK_OWNER');
  process.exit(1);
}

const r = await ensureFork({ upstreamOwner, upstreamRepo, accepter });
console.log(JSON.stringify(r));