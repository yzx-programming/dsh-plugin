@echo off
REM 原型启动：先编辑 config.json 填入飞书 app 凭证，再双击本脚本
cd /d "%~dp0"
if not exist config.json (
  echo [!] 缺 config.json，请先复制 config.template.json 为 config.json 并填入 appId/appSecret
  pause
  exit /b 1
)
node_modules\.bin\lark-acp.cmd --config ./config.json --cwd E:/Desktop/herdr-workspace proxy --agent dsh
pause