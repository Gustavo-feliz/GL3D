@echo off
cd /d "%~dp0"
title Gerador 3D
if not exist .venv (
  echo Criando ambiente pela primeira vez...
  python -m venv .venv || (echo Instale o Python 3.10+ em python.org marcando "Add to PATH" & pause & exit /b)
  .venv\Scripts\python -m pip install -q --upgrade pip
  .venv\Scripts\python -m pip install -q -r requirements.txt
)
echo Abrindo em http://127.0.0.1:8765  (feche esta janela para parar)
.venv\Scripts\python app.py
pause
