;(() => {
  // DSH updates the tab title when the active session changes.
  const prefixTitle = () => {
    if (!document.title.startsWith("ETSC · ")) document.title = "ETSC · " + document.title
  }
  prefixTitle()
  new MutationObserver(prefixTitle).observe(document.querySelector("title"), { childList: true })
  const byId = (id) => document.getElementById("etsc-" + id)
  const details = byId("details")
  const summary = byId("summary")
  const groups = byId("groups")
  const list = byId("modules")
  const count = byId("count")
  const ping = byId("ping")
  const result = byId("result")

  function render({ plugin, hosts, presets, revision }) {
    const loop = hosts.find((name) => name === "@deepseek-ai/dsh-agent-loop")
    const started = new Date(plugin.startedAt).toLocaleTimeString("zh-CN")
    summary.dataset.ready = String(plugin.status === "Active")
    summary.textContent = "原生插件 " + plugin.name + " · " + plugin.status
    byId("name").textContent = plugin.name + " · " + plugin.status
    byId("instance").textContent = "Instance #" + plugin.id + " · " + started + " 启动"
    byId("source").textContent = plugin.source
    ping.disabled = plugin.status !== "Active"
    byId("loop").textContent = loop ?? "未激活"
    byId("revision").textContent = "@etsc/core Registry · r" + revision

    groups.replaceChildren()
    for (const group of [...presets, { id: "宿主", ready: true, modules: hosts }]) {
      const button = document.createElement("button")
      button.textContent = group.id
      button.onclick = () => {
        for (const tab of groups.children) tab.setAttribute("aria-pressed", String(tab === button))
        const label = group.isDefault ? "默认预设 · " : ""
        count.textContent = group.ready ? label + group.modules.length + " 个已激活的插件实例" : "预设加载失败"
        list.replaceChildren(...group.modules.map((name) => {
          const row = document.createElement("li")
          row.textContent = name
          return row
        }))
        list.scrollTop = 0
      }
      groups.append(button)
      if (group.isDefault) button.click()
    }
    if (!groups.querySelector("[aria-pressed=true]")) groups.firstChild.click()
  }

  async function refresh() {
    try {
      const response = await fetch("./etsc/runtime", { cache: "no-store" })
      if (!response.ok) throw new Error()
      render(await response.json())
    } catch {
      summary.dataset.ready = "false"
      ping.disabled = true
      byId("name").textContent = "插件状态未知"
      byId("instance").textContent = ""
      summary.textContent = count.textContent = "暂时无法读取运行状态"
      groups.replaceChildren()
      list.replaceChildren()
      byId("loop").textContent = byId("revision").textContent = "—"
    }
  }

  ping.onclick = async () => {
    ping.disabled = true
    try {
      const response = await fetch("./etsc/ping", { method: "POST" })
      if (!response.ok) throw new Error()
      result.textContent = await response.json()
    } catch {
      result.textContent = "插件调用失败，请重新打开面板检查运行状态。"
    } finally {
      ping.disabled = false
    }
  }
  byId("inspect").onclick = () => {
    details.showModal()
    refresh()
  }
  refresh()
})()
