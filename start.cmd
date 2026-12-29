@echo off
setlocal
cd /d "%~dp0"
set "NODE=node"
if exist "runtime\node.exe" set "NODE=runtime\node.exe"
"%NODE%" server\start.mjs --open
if errorlevel 1 pause
