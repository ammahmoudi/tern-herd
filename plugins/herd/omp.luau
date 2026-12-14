--!strict
-- Read-only native projection; hc keeps owning the original agent.
local ui = tern.ui
local M = {}

type State = {
  cx: BlockCx, address: string, hc: string, file: string?, explicit: string?,
  session: string?, content: any, error: string?, busy: boolean,
  timer: TimerHandle?, paused: boolean, serial: number, status: string?,
}
local running: { [number]: State } = {}
local refresh: (State) -> ()

local function stop(state: State)
  if running[state.cx.pane] == state then running[state.cx.pane] = nil end
  if state.timer then state.timer:cancel(); state.timer = nil end
  state.serial += 1
end

local function alive(state: State): boolean
  if running[state.cx.pane] ~= state then return false end
  for _, pane in tern.pane.list() do
    if pane.pane == state.cx.pane then return true end
  end
  stop(state)
  return false
end

local function schedule(state: State)
  if state.paused or state.timer or not alive(state) then return end
  state.timer = tern.timer(2000, function()
    state.timer = nil
    if alive(state) then refresh(state) end
  end)
end

refresh = function(state: State)
  if not alive(state) or state.busy then return end
  state.busy = true
  state.serial += 1
  local serial = state.serial
  local function valid(): boolean
    return alive(state) and state.serial == serial
  end
  local function finish(problem: string?)
    if not valid() then return end
    state.busy = false
    state.error = problem
    state.cx:render()
    schedule(state)
  end
  local ok, err = pcall(function()
    tern.process.run({ state.hc, "get", state.address, "--json" }, { timeout_ms = 10000 }, function(result: ProcessResult)
      if not valid() then return end
      if result.status ~= 0 or result.timed_out then
        state.content = nil
        finish("Cannot read the hc terminal. Return to Herd to check its status.")
        return
      end
      local decoded, terminal = pcall(tern.json.decode, result.stdout)
      if not decoded or type(terminal) ~= "table" or terminal.address ~= state.address then
        state.content = nil
        finish("hc returned unexpected terminal details.")
        return
      end
      local labels = terminal.labels
      local session = if type(labels) == "table" and type(labels["agent.session"]) == "string"
        then labels["agent.session"] else nil
      if session ~= state.session then
        state.file, state.content = nil, nil
        state.session = session
      end
      state.status = if type(terminal.status) == "table" then terminal.status.state else terminal.state
      local request = tern.json.encode({ terminal = terminal, file = state.explicit or (if session then state.file else nil) })
      local started, spawn_error = pcall(function()
        tern.process.run({ "node", tern.plugin.dir .. "/omp-session.mjs" },
          { stdin = request, timeout_ms = 10000 }, function(read: ProcessResult)
            if not valid() then return end
            local parsed, data = pcall(tern.json.decode, read.stdout)
            if not parsed or type(data) ~= "table" then
              state.content = nil
              finish("Transcript reader failed. Node.js 20+ must be installed on the Tern host.")
            elseif type(data.error) == "string" then
              state.content = nil
              finish(data.error)
            elseif read.status ~= 0 or read.timed_out or type(data.messages) ~= "table" then
              state.content = nil
              finish("Transcript reader did not complete successfully.")
            else
              state.content = data
              state.file = data.file
              finish(nil)
            end
          end)
      end)
      if not started then finish("Cannot start the transcript reader: " .. tostring(spawn_error)) end
    end)
  end)
  if not ok then finish("Cannot start hc: " .. tostring(err)) end
end

local function parts_view(message: any): { Node }
  local nodes: { Node } = {}
  for index, part in message.parts do
    local node: Node
    if part.kind == "thinking" then
      node = ui.section("Thinking", { ui.md(part.text) })
    elseif part.kind == "tool" then
      node = ui.section(part.name, { ui.code(part.text, "json") })
    elseif part.kind == "notice" then
      node = ui.text(ui.span(part.text, "muted"))
    elseif message.role == "toolResult" then
      node = ui.code(part.text, "text")
    else
      node = ui.md(part.text)
    end
    local props: { [string]: any } = node.p or {}
    props.key = tostring(index)
    node.p = props
    table.insert(nodes, node)
  end
  return nodes
end

function M.register()
  tern.block.define("omp", {
    font = "sans",
    init = function(cx: BlockCx, args: { string }, saved: any): State
      local previous = running[cx.pane]
      if previous then stop(previous) end
      local config: any = if type(saved) == "table" then saved else {}
      for _, arg in args do
        local name, value = string.match(arg, "^(%w+)=(.*)$")
        if name == "address" or name == "hc" or name == "file" then config[name] = value end
      end
      local state: State = {
        cx = cx, address = config.address or "", hc = config.hc or "hc",
        explicit = config.file, busy = false, paused = false, serial = 0,
      }
      running[cx.pane] = state
      refresh(state)
      return state
    end,
    title = function(state: State): string?
      return "OMP · " .. state.address
    end,
    view = function(state: State): BlockView
      local nodes: { Node } = {
        ui.node("row", { gap = "md", wrap = true }, {
          ui.text("OMP · " .. state.address),
          ui.badge(state.status or "loading", "muted"),
          ui.button("Refresh", { act = "refresh" }),
          ui.button(if state.paused then "Follow" else "Pause", { act = "pause" }),
        }),
        ui.text(ui.span("Read-only saved transcript · completed messages, not token streaming", "muted")),
      }
      if state.error then
        table.insert(nodes, ui.card("Transcript unavailable", {
          ui.text(state.error),
          ui.text(ui.span("Return to Herd and use Choose OMP file… for a custom profile or session directory.", "muted")),
        }))
      elseif state.content then
        local content = state.content
        if content.verified ~= true then
          table.insert(nodes, ui.text(ui.span("User-selected transcript; hc has no session ID to verify the association.", "warning")))
        end
        table.insert(nodes, ui.text(content.title))
        if content.hidden > 0 then
          table.insert(nodes, ui.text(ui.span(tostring(content.hidden) .. " older messages omitted", "muted")))
        end
        for _, message in content.messages do
          local title = if message.role == "user" then "You"
            elseif message.role == "assistant" then "OMP"
            elseif message.role == "toolResult" then (message.toolName or "Tool result")
            elseif message.role == "summary" then "Summary" else "Session"
          table.insert(nodes, ui.card(title, parts_view(message), {
            key = message.id, meta = message.model,
          }))
        end
        if #content.messages == 0 then table.insert(nodes, ui.text("No saved conversation messages yet.")) end
      else
        table.insert(nodes, ui.text("Reading OMP transcript…"))
      end
      return { main = ui.node("col", { gap = "lg", role = "herd.omp" }, nodes) }
    end,
    event = function(state: State, ev: UiEvent)
      if ev.ev ~= "action" then return end
      if ev.act == "refresh" then refresh(state)
      elseif ev.act == "pause" then
        state.paused = not state.paused
        if state.paused and state.timer then state.timer:cancel(); state.timer = nil end
        if not state.paused then refresh(state) end
      end
      state.cx:render()
    end,
    save = function(state: State): any
      -- No transcript contents or discovered file paths in plugin KV.
      return { address = state.address, hc = state.hc }
    end,
  })
  tern.on("unload", function()
    for _, state in running do stop(state) end
  end)
end

return M
