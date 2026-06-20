/**
 * Сброс рабочей области экрана (SPI_SETWORKAREA) — используется ТОЛЬКО
 * при старте приложения, чтобы очистить возможный «остаток» от
 * предыдущего аварийно завершённого запуска (крэш / kill).
 *
 * Раньше модуль ещё и резервировал место под панель снизу, но с
 * переходом панели в свободный режим (drag + смена ориентации) это
 * больше не нужно — панель может быть где угодно.
 */

const { execFileSync } = require('child_process')
const fs   = require('fs')
const os   = require('os')
const path = require('path')

const TMP_SCRIPT = path.join(os.tmpdir(), 'ai-organizer-workarea.ps1')

function buildSetScript(top, right, bottom) {
  return `
Add-Type @"
using System;
using System.Runtime.InteropServices;

public class ScreenWorkArea {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int left, top, right, bottom;
    }

    // SPI_SETWORKAREA = 0x002F
    // SPIF_SENDCHANGE = 0x0002 (уведомить все окна об изменении)
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SystemParametersInfo(
        uint uiAction, uint uiParam, ref RECT pvParam, uint fWinIni);

    public static void Set(int top, int right, int bottom) {
        RECT rc = new RECT { left = 0, top = top, right = right, bottom = bottom };
        bool ok = SystemParametersInfo(0x002F, 0, ref rc, 0x0002);
        Console.WriteLine(ok ? "OK" : "FAIL:" + Marshal.GetLastWin32Error());
    }
}
"@

[ScreenWorkArea]::Set(${top}, ${right}, ${bottom})
`
}

function runPS(script) {
  try {
    fs.writeFileSync(TMP_SCRIPT, script, { encoding: 'utf8' })
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', TMP_SCRIPT
    ], { timeout: 10000, encoding: 'utf8' })
    return { ok: out.trim().startsWith('OK'), output: out.trim() }
  } catch (err) {
    return { ok: false, error: err.stderr || err.message }
  }
}

function restoreWorkArea(screenWidth, screenHeight) {
  console.log('WorkArea: восстанавливаем исходную область')
  const res = runPS(buildSetScript(0, screenWidth, screenHeight))
  console.log('WorkArea restore:', res.output || res.error)
}

module.exports = { restoreWorkArea }
