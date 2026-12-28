@echo off
chcp 65001 >nul
setlocal

cd /d "%~dp0"

REM 可选：手动指定 sing-box 路径（默认会自动找当前目录/bin 下的 sing-box.exe）
REM set SING_BOX=%~dp0sing-box.exe

node scripts\check_nodes.mjs --limit 20

echo.
echo Done. Updated: data\nodes.json, data\nodes.js, data\sub.txt, data\sub-base64.txt
pause
