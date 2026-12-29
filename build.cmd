@echo off
setlocal
cd /d "%~dp0"
set "NODE=node"
if exist "runtime\node.exe" set "NODE=runtime\node.exe"
"%NODE%" node_modules\vite\bin\vite.js build
if errorlevel 1 exit /b 1
"%NODE%" --test test/*.test.mjs
if errorlevel 1 exit /b 1
"%NODE%" test\browser.mjs
if errorlevel 1 exit /b 1
"%NODE%" test\dispatch-browser.mjs
