import QtQuick
import Quickshell
import Quickshell.Io
import qs.Ui

// What phil's music player (musicview's, in the engine: apps/musicview/player.js)
// is playing: "󰝚 Song — Artist" (󰏤: paused; 󰐹: a station, and what's on
// it), with a thin bar under it, how far into the song. Click: play/pause; middle
// click: the next song (the next station); right click: musicview's window; the
// wheel: the volume. From what the engine writes ($XDG_RUNTIME_DIR/phil/music.json,
// see apps/musicview/server.js; more than 25 s old: the engine's gone). Nothing in the
// player (or no engine): what was played last, dimmed ("󰐊 Song — Artist":
// $XDG_STATE_HOME/phil/music-last.json), click: played again (`musicview play-last`,
// the engine started if it isn't); nothing ever: just 󰝚, click: musicview's window.
BarWidget {
  id: root
  moduleName: "phil-music"

  property var music: null
  property real now: Date.now()
  property int volumeWanted: -1 // the wheel's, till the engine has it
  readonly property var playing: music && now - (music.updated || 0) < 25000 ? music.now : null
  readonly property bool paused: music ? music.paused === true : false
  // Where it is: as written, and on since while it plays.
  readonly property real position: music && playing
    ? Math.max(0, (music.position || 0) + (paused ? 0 : (now - music.updated) / 1000)) : 0
  readonly property real duration: music && music.duration ? music.duration : 0
  property var last: null // what was played last: {song: {title, artist}} or {station: {name}}

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  FileView {
    id: lastFile
    path: (Quickshell.env("XDG_STATE_HOME") || Quickshell.env("HOME") + "/.local/state") + "/phil/music-last.json"
    watchChanges: true
    printErrors: false
    onFileChanged: reload()
    onLoaded: {
      try {
        root.last = JSON.parse(text())
      } catch (e) {
        root.last = null
      }
    }
    onLoadFailed: root.last = null
  }
  function lastLabel(l) {
    if (!l) return ""
    if (l.station) return l.station.name || ""
    return l.song ? (l.song.artist ? l.song.title + " — " + l.song.artist : l.song.title) || "" : ""
  }

  FileView {
    id: file
    path: Quickshell.env("XDG_RUNTIME_DIR") + "/phil/music.json"
    watchChanges: true
    printErrors: false
    onFileChanged: reload()
    onLoaded: {
      try {
        root.music = JSON.parse(text())
      } catch (e) {
        root.music = null
      }
      if (root.music && root.music.volume === root.volumeWanted) root.volumeWanted = -1
      root.now = Date.now()
    }
    onLoadFailed: root.music = null
  }

  // The position as it plays, and the file going stale (the engine gone).
  // (Every 5 s while there's nothing of phil's to show: looked for each second, for as long as the bar ran.)
  Timer {
    interval: root.music === null ? 5000 : 1000
    running: true
    repeat: true
    onTriggered: {
      root.now = Date.now()
      if (root.music === null) file.reload()
    }
  }

  function short(s) {
    return s.length > 32 ? s.slice(0, 31) + "…" : s
  }
  function time(s) {
    s = Math.floor(s)
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, "0")
    return h ? h + ":" + String(m).padStart(2, "0") + ":" + sec : m + ":" + sec
  }
  function label(p) {
    if (p.station) return p.title ? [p.artist, p.title].filter(Boolean).join(" — ") : p.station
    return p.artist ? p.title + " — " + p.artist : p.title
  }
  function icon(p) {
    return root.paused ? "󰏤" : p.station ? "󰐹" : "󰝚"
  }
  function tooltip(p) {
    const lines = p.station
      ? [p.station, [p.artist, p.title].filter(Boolean).join(" — ")]
      : [p.title, p.artist, p.album, root.duration ? root.time(root.position) + " / " + root.time(root.duration) : ""]
    lines.push((root.paused ? "Paused" : "Playing") + ", volume " + (root.volumeWanted >= 0 ? root.volumeWanted : root.music.volume) + "%")
    lines.push("Click: " + (root.paused ? "play" : "pause") + " · Middle click: next" + (p.station ? " station" : "")
      + " · Right click: Music & radio · Wheel: volume")
    return lines.filter(Boolean).join("\n")
  }

  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: root.playing ? root.icon(root.playing) + " " + root.short(root.label(root.playing))
      : root.last ? "󰐊 " + root.short(root.lastLabel(root.last)) : "󰝚"
    opacity: root.playing ? 1 : 0.6
    tooltipText: root.playing ? root.tooltip(root.playing)
      : root.last ? "Played last: " + root.lastLabel(root.last) + "\nClick: play it · Right click: Music & radio" : "Music & radio (click)"
    onPressed: function(b) {
      if (!root.bar) return
      if (!root.playing) {
        if (b === Qt.LeftButton && root.last) root.bar.run("musicview play-last")
        else if (b === Qt.LeftButton || b === Qt.RightButton) root.bar.run("musicview")
        return
      }
      if (b === Qt.LeftButton) root.bar.run("musicview toggle")
      else if (b === Qt.MiddleButton) root.bar.run(root.playing.station ? "musicview next-station" : "musicview next")
      else if (b === Qt.RightButton) root.bar.run("musicview")
    }
    onWheelMoved: function(delta) {
      if (!root.bar || !root.music || delta === 0) return
      const from = root.volumeWanted >= 0 ? root.volumeWanted : root.music.volume
      root.volumeWanted = Math.max(0, Math.min(100, from + (delta > 0 ? 5 : -5)))
      root.bar.run("musicview --volume " + root.volumeWanted)
    }
  }

  // How far into the song, under its text.
  Rectangle {
    id: track
    visible: root.playing !== null && root.duration > 0
    anchors.bottom: parent.bottom
    anchors.bottomMargin: 3
    anchors.horizontalCenter: parent.horizontalCenter
    width: Math.max(0, button.width - button.scaledHorizontalMargin * 2)
    height: 2
    radius: 1
    color: button.foreground
    opacity: 0.25
  }
  Rectangle {
    visible: track.visible
    anchors.left: track.left
    anchors.verticalCenter: track.verticalCenter
    width: root.duration ? track.width * Math.min(1, root.position / root.duration) : 0
    height: 2
    radius: 1
    color: button.foreground
    opacity: root.paused ? 0.5 : 1
  }
}
