@echo off
title NautiLab - Backtesting Cuantitativo Local
cd /d "%~dp0.."
set HOST=127.0.0.1
set PORT=3000
set NODE_ENV=production
echo Iniciando NautiLab en http://127.0.0.1:3000 (100%% local y offline)...
start "" "http://127.0.0.1:3000"
node server.ts
pause
