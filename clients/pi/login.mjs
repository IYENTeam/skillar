#!/usr/bin/env bun
import { login } from "../oauth-login.mjs";

try { await login("pi"); }
catch (error) { console.error(error.message); process.exitCode = 1; }
