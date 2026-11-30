import { app, BrowserWindow, ipcMain, Menu, nativeImage, screen, Tray } from 'electron'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import type { Scene, SnowCommand, WindowRect } from '../shared/types'


// A 16×16 snowflake, drawn pixel by pixel
function createTrayIcon(): Electron.NativeImage {
  const size = 16
  const pixels = Buffer.alloc(size * size * 4) // 4 bytes per pixel (blue, green, red, alpha), all transparent
  const isMac = process.platform === 'darwin'
  const shade = isMac ? 0 : 255 // black on macOS (it recolors it), white elsewhere

  const setPixel = (x: number, y: number): void => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    const offset = (y * size + x) * 4
    pixels[offset] = shade     // blue
    pixels[offset + 1] = shade // green
    pixels[offset + 2] = shade // red
    pixels[offset + 3] = 255   // alpha: fully visible
  }

  const center = 8
  for (let step = -6; step <= 6; step++) { // straight arms, 13 px long
    setPixel(center + step, center)
    setPixel(center, center + step)
  }
  for (let step = -4; step <= 4; step++) { // diagonal arms, 9 px long
    setPixel(center + step, center + step)
    setPixel(center + step, center - step)
  }
  const tips = [[0, -6], [0, 6], [-6, 0], [6, 0], [-4, -4], [4, 4], [-4, 4], [4, -4]]
  for (const [tipX, tipY] of tips) { // a small "+" dot at the end of each arm
    for (const [nearX, nearY] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
      setPixel(center + tipX + nearX, center + tipY + nearY)
    }
  }

  const image = nativeImage.createFromBitmap(pixels, { width: size, height: size })
  if (isMac) image.setTemplateImage(true) // macOS turns it white or black to match the menu bar
  return image
}


let tray: Tray | null = null // keep it in a variable, or it gets cleaned up and disappears


function sendCommand(command: SnowCommand): void {
  overlay?.webContents.send('cmd', command)
}

let panel: BrowserWindow | null = null
let panelHiddenAt = 0

function createPanel(): void {
  panel = new BrowserWindow({
    width: 260,
    height: 310,
    show: false,        // hidden until you click the tray icon
    frame: false,       // no title bar, so it looks like a menu
    transparent: true,  // invisible window, so the panel's rounded corners show
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  panel.setAlwaysOnTop(true, 'screen-saver', 1) // one level above the snow

  // Click anywhere else → hide, like a normal menu
  panel.on('blur', () => {
    panel?.hide()
    panelHiddenAt = Date.now()
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    panel.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/settings.html`)
  } else {
    panel.loadFile(join(__dirname, '../renderer/settings.html'))
  }
}

function togglePanel(): void {
  if (!panel || !tray) return
  if (panel.isVisible()) return panel.hide()
  if (Date.now() - panelHiddenAt < 250) return // this click is what just closed it
  if (process.platform == 'linux') {
    const { workArea } = screen.getPrimaryDisplay()
    const { width } = panel.getBounds()
    panel.setPosition(workArea.x + workArea.width - width, workArea.y)
    panel.show()
    panel.focus()
    return
  }

  const trayBounds = tray.getBounds()
  const panelBounds = panel.getBounds()
  const workArea = screen.getDisplayNearestPoint({ x: trayBounds.x, y: trayBounds.y }).workArea

  // Centered on the icon: below it if the tray is at the top (Mac), above it if at the bottom (Windows)
  let x = Math.round(trayBounds.x + trayBounds.width / 2 - panelBounds.width / 2)
  let y = trayBounds.y < workArea.y + workArea.height / 2
    ? trayBounds.y + trayBounds.height
    : trayBounds.y - panelBounds.height
  // Keep it fully on screen
  x = Math.min(Math.max(x, workArea.x), workArea.x + workArea.width - panelBounds.width)
  y = Math.min(Math.max(y, workArea.y), workArea.y + workArea.height - panelBounds.height)

  panel.setPosition(x, y)
  panel.show()
  panel.focus()
}


function createTray(): void {
  tray = new Tray(createTrayIcon())
  tray.setToolTip('Desktop Snow')
 
  if(process.platform === 'linux') {
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'settings', click: togglePanel },
        { label: 'Quit', click: () => app.quit() }
      ])
    )
    return

  }
  tray.on('click', togglePanel)
  tray.on('right-click', togglePanel)
}

const SKIP_OWNERS = new Set([
  'Dock',
  'Window Server',
  'WindowManager',
  'Control Center',
  'Notification Center',
  'SystemUIServer',
  'Spotlight',
  'loginwindow',
  'Wallpaper',
  'Screenshot',
  'TextInputMenuAgent',
  'Windows Explorer',
  'Windows Shell Experience Host',
  'Search',
  'Start'
])
const SKIP_TITLES = new Set(['Program Manager', 'Taskbar'])

// import for get-window, incase it cant be imported this is a safe way
type GetWindows = typeof import('get-windows')
let getWindows: GetWindows | null = null

async function loadGetWindows(): Promise<void> {
  try {
    getWindows = await import('get-windows')
  } catch (error) {
    console.warn('get-windows not available, taskbar snow only:', error)
  }
}
const run = promisify(execFile)

async function fixLinuxRect(windowId: number, rect: Electron.Rectangle): Promise<Electron.Rectangle | null> {
  try {
    const { stdout } = await run('xprop', ['-id', String(windowId), '_NET_WM_STATE', '_NET_FRAME_EXTENTS', '_GTK_FRAME_EXTENTS'])
    if (stdout.includes('_NET_WM_STATE_HIDDEN')) return null
    const readExtents = (name: string): number[] => {
      const match = stdout.match(new RegExp(`^${name}\\(CARDINAL\\) = (.+)$`, 'm'))
      return match ? match[1].split(',').map(Number) : [0, 0, 0, 0]
    }
    const [left, right, top, bottom] = readExtents('_NET_FRAME_EXTENTS')
    const [shadowLeft, shadowRight, shadowTop, shadowBottom] = readExtents('_GTK_FRAME_EXTENTS')

    return {
      x: rect.x - left + shadowLeft,
      y: rect.y - top + shadowTop,
      width: rect.width + left + right - shadowLeft - shadowRight,
      height: rect.height + top + bottom - shadowTop - shadowBottom
    }
  } catch {
    return null
  }
}

async function buildScene(): Promise<Scene> {
  const display = screen.getPrimaryDisplay()
  const screenBounds = display.bounds // the whole screen
  const workArea = display.workArea // the screen minus the taskbar
  const windows: WindowRect[] = []

  if (getWindows) {
    const openWindowList = await getWindows.openWindows({
      accessibilityPermission: false,
      screenRecordingPermission: false
    })
    const frontToBack = process.platform === 'linux' ? [...openWindowList].reverse() : openWindowList
    for (const win of frontToBack) {
      if (win.owner.processId === process.pid) continue // our own overlay
      if (SKIP_OWNERS.has(win.owner.name) || SKIP_TITLES.has(win.title)) continue

      let rect = {
        x: win.bounds.x,
        y: win.bounds.y,
        width: win.bounds.width,
        height: win.bounds.height
      }
      if (process.platform === 'win32') rect = screen.screenToDipRect(null, rect)
      if (process.platform === 'linux') {
        const fixed = await fixLinuxRect(win.id, rect)
        if (!fixed) continue
        rect = fixed
      }

      if (rect.width < 120 || rect.height < 60) continue // too small
      const coversAll =
        rect.x <= screenBounds.x &&
        rect.y <= screenBounds.y &&
        rect.x + rect.width >= screenBounds.x + screenBounds.width &&
        rect.y + rect.height >= screenBounds.y + screenBounds.height
      if (coversAll) continue // desktop or fullscreen
      const offScreen =
        rect.x + rect.width <= screenBounds.x ||
        rect.x >= screenBounds.x + screenBounds.width ||
        rect.y + rect.height <= screenBounds.y ||
        rect.y >= screenBounds.y + screenBounds.height
      if (offScreen) continue

      windows.push({
        id: String(win.id),
        x: rect.x - screenBounds.x,
        y: rect.y - screenBounds.y,
        w: rect.width,
        h: rect.height
      })
    }
  }

    let active: WindowRect | undefined
      if (getWindows) {
        const activeWin = await getWindows.activeWindow({
          accessibilityPermission: false,
          screenRecordingPermission: false
        })
        const skip =
          !activeWin ||
          activeWin.owner.processId === process.pid ||
          SKIP_OWNERS.has(activeWin.owner.name) ||
          SKIP_TITLES.has(activeWin.title) // e.g. the desktop itself
        if (activeWin && !skip) {
          let rect = { x: activeWin.bounds.x, y: activeWin.bounds.y, width: activeWin.bounds.width, height: activeWin.bounds.height }
          if (process.platform === 'win32') rect = screen.screenToDipRect(null, rect)
          if (process.platform === 'linux') rect = (await fixLinuxRect(activeWin.id, rect)) ?? rect
          active = {
            id: String(activeWin.id),
            x: rect.x - screenBounds.x,
            y: rect.y - screenBounds.y,
            w: rect.width,
            h: rect.height
          }
        }
      }

  const bar = {
    x1: workArea.x - screenBounds.x,
    x2: workArea.x - screenBounds.x + workArea.width,
    y: workArea.y - screenBounds.y + workArea.height
  }
  return { bar, windows, active }
}

async function poll(): Promise<void> {
  try {
    if (overlay && !overlay.isDestroyed()) {
      overlay.webContents.send('scene', await buildScene())
    }
  } catch (error) {
    console.warn('poll failed:', error)
  }
  setTimeout(poll, 150)
}

let overlay: BrowserWindow | null = null

function createWindow(): void {
  const display = screen.getPrimaryDisplay()

  overlay = new BrowserWindow({
    ...display.bounds,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true, // no taskbar button
    focusable: false, // never steals keyboard focus from your apps
    alwaysOnTop: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false // keep animating even when "in the background"
    }
  })

  // On macOS the 'screen-saver' level also sits above the Dock and the menu bar, so the
  // snow overlay paints over them. Dropping to 'floating' keeps the overlay above normal
  // windows while letting the Dock and menu bar stay in front, where they belong. Other
  // platforms keep the original behaviour.
  overlay.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'screen-saver')
  overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  overlay.setIgnoreMouseEvents(true, { forward: true })

  if (process.platform === 'linux') {
    setTimeout(() => overlay?.setBounds(screen.getPrimaryDisplay().bounds), 600)
  }

  // Developer tools in a separate window, only while developing
  if (is.dev) overlay.webContents.openDevTools({ mode: 'detach' })

  // Load the page: dev server URL while developing, built file in production
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    overlay.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    overlay.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

if (!app.requestSingleInstanceLock()) app.quit()

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(() => {
  const refit = (): void => overlay?.setBounds(screen.getPrimaryDisplay().bounds)
  screen.on('display-metrics-changed', refit)
  screen.on('display-added', refit)
  screen.on('display-removed', refit)
  // Set app user model id for windows
  electronApp.setAppUserModelId('com.frosty.app')

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  createWindow()
  createTray()
  createPanel()
  app.dock?.hide() // macOS only: no Dock icon for a background app

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })

  ipcMain.on('set-ignore', (_event, ignore) => {
    overlay?.setIgnoreMouseEvents(!!ignore, { forward: true })
  })

  // Commands from the settings window get passed on to the snow window
  ipcMain.on('cmd', (_event, command: SnowCommand) => sendCommand(command))
  ipcMain.on('quit', () => app.quit())

  loadGetWindows().then(poll)
})

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.
