@echo off
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (set PY=py& set PYW=pyw) else (set PY=python& set PYW=pythonw)
title Organizador de proyectos
%PY% organizador.py
pause
