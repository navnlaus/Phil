import QtQuick
import Quickshell
import Quickshell.Io
import qs.Ui

// The system's load, every 2 s: "󰢮 12% 2.1G  󰻠 4%  󰍛 15G": the GPU's load and the memory used
// on it (NVIDIA's: nvidia-smi; none: left out), the CPU's load (all its cores', since the last
// look) and the memory used (not counting what's cache). Click: phil's browser's System load
// page (`browser browser:load`: the browser started if it isn't).
BarWidget {
  id: root
  moduleName: "phil-load"

  property var gpu: null // {util (%), used, total (MiB)}
  property int cpu: -1 // %
  property var mem: null // {used, total} (bytes)
  property var lastCpu: null // [idle, total] (jiffies), the last look's

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  Process {
    id: reader
    command: ["sh", "-c", "nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>/dev/null | head -1; echo @; head -1 /proc/stat; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo"]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: root.parse(text)
    }
  }
  Timer {
    interval: 2000
    running: true
    repeat: true
    triggeredOnStart: true
    onTriggered: if (!reader.running) reader.running = true
  }

  function parse(text) {
    const parts = text.split("@\n")
    const g = (parts[0] || "").trim().split(",").map(function(s) { return Number(s.trim()) })
    root.gpu = g.length === 3 && g.every(function(x) { return isFinite(x) }) ? { util: g[0], used: g[1], total: g[2] } : null
    const lines = (parts[1] || "").split("\n")
    const c = (lines[0] || "").trim().split(/\s+/).slice(1).map(Number)
    if (c.length >= 4) {
      const idle = c[3] + (c[4] || 0)
      let total = 0
      for (let i = 0; i < Math.min(8, c.length); i++) total += c[i] || 0
      if (root.lastCpu && total > root.lastCpu[1]) root.cpu = Math.round((1 - (idle - root.lastCpu[0]) / (total - root.lastCpu[1])) * 100)
      root.lastCpu = [idle, total]
    }
    let t = 0, a = 0
    for (const l of lines) {
      const m = /^(MemTotal|MemAvailable):\s+(\d+)/.exec(l)
      if (m && m[1] === "MemTotal") t = Number(m[2]) * 1024
      else if (m) a = Number(m[2]) * 1024
    }
    root.mem = t ? { used: t - a, total: t } : null
  }

  function gb(bytes) {
    return (bytes / 1073741824).toFixed(1)
  }
  readonly property string label: [
    root.gpu ? "󰢮 " + root.gpu.util + "% " + root.gb(root.gpu.used * 1048576) + "G" : "",
    root.cpu >= 0 ? "󰻠 " + root.cpu + "%" : "",
    root.mem ? "󰍛 " + root.gb(root.mem.used) + "G" : ""
  ].filter(function(s) { return s }).join("  ")

  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    text: root.label || "󰢮"
    tooltipText: [
      root.gpu ? "GPU: " + root.gpu.util + "% · its memory " + root.gb(root.gpu.used * 1048576) + " of " + root.gb(root.gpu.total * 1048576) + " GB" : "No NVIDIA GPU (nvidia-smi)",
      root.cpu >= 0 ? "CPU: " + root.cpu + "%" : "",
      root.mem ? "Memory: " + root.gb(root.mem.used) + " of " + root.gb(root.mem.total) + " GB used" : "",
      "Click: System load (phil's browser)"
    ].filter(function(s) { return s }).join("\n")
    onPressed: function(b) {
      if (root.bar && b === Qt.LeftButton) root.bar.run("browser browser:load")
    }
  }
}
