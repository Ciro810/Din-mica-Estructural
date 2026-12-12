@echo off
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (set PY=py& set PYW=pyw) else (set PY=python& set PYW=pythonw)
%PY% organizador.py --detener
timeout /t 3 >nul
