import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shimScript } from '../server/engines/proc.ts';

// Which script a Windows `.cmd` shim runs: the one on the line that passes the arguments on.

test("Node's own npx.cmd runs npx-cli.js, not the npm-prefix.js it calls first", () => {
  const npx = [
    ':: Created by npm, please don\'t edit manually.',
    '@ECHO OFF',
    'SETLOCAL',
    'SET "NODE_EXE=%~dp0\\node.exe"',
    'SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"',
    'SET "NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npx-cli.js"',
    'FOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"\') DO (',
    '  SET "NPM_PREFIX_NPX_CLI_JS=%%F\\node_modules\\npm\\bin\\npx-cli.js"',
    ')',
    '"%NODE_EXE%" "%NPX_CLI_JS%" %*',
  ].join('\r\n');
  assert.equal(shimScript(npx), 'node_modules\\npm\\bin\\npx-cli.js');
});

test('a package shim made by npm names its script directly', () => {
  const vite = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\..\\vite\\bin\\vite.js" %*',
  ].join('\r\n');
  assert.equal(shimScript(vite), '..\\vite\\bin\\vite.js');
});

test('a shim whose script has no .js name is left to cmd.exe', () => {
  assert.equal(shimScript('@ECHO off\r\n"%_prog%"  "%dp0%\\..\\typescript\\bin\\tsc" %*'), undefined);
});
