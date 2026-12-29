extends Node3D
# lisa-avatar-godot — VRM avatar with lipsync (TCP 8799, newline-delimited JSON).

const PORT := 8799
const FALLBACK_OPEN := 0.6
const VOWELS := "aeiouy"
const VIS := {'a': 'aa', 'e': 'ee', 'i': 'ih', 'y': 'ih', 'o': 'oh', 'u': 'ou', 'w': 'ou'}
const DIGRAPH := {'oo': 'ou', 'ou': 'ou', 'ue': 'ou', 'ui': 'ou', 'oa': 'oh', 'au': 'oh', 'aw': 'oh', 'oi': 'oh', 'oy': 'oh', 'ea': 'ee', 'ee': 'ee', 'ai': 'ee', 'ay': 'ee', 'ei': 'ee', 'ie': 'ih'}
# VRM 1.0 viseme -> Fcl_MTH_* blend-shape index (from GLB targetNames).
const BS_INDEX := {'aa': 39, 'ih': 40, 'ou': 41, 'ee': 42, 'oh': 43}

var face_meshes: Array[MeshInstance3D] = []
var segments: Array = []
var anchor := 0.0
var server: TCPServer = null
var conn: StreamPeerTCP = null
var buffer := ""
var _start_ms := 0
var _fps_logged := false
var _listening := false
var _listen_retry_ms := 0

func _ready() -> void:
	_start_ms = Time.get_ticks_msec()
	# The overlay is persistent: don't let a stray close request silently kill it.
	get_tree().auto_accept_quit = false

	var gltf := GLTFDocument.new()
	var state := GLTFState.new()
	var err: int = gltf.append_from_file("res://models/kim.glb", state)
	if err != OK:
		print("GLB_LOAD_FAILED err=", err)
		return
	var model: Node = gltf.generate_scene(state)
	if model == null:
		print("GLB_GENERATE_FAILED")
		return
	add_child(model)
	_find_face_meshes(model)
	var bones: int = _count_bones(model)
	print("MODEL_LOADED bones=", bones, " face_meshes=", face_meshes.size())

	var key := DirectionalLight3D.new()
	key.rotation_degrees = Vector3(-45, 30, 0)
	key.light_energy = 1.5
	add_child(key)
	var fill := DirectionalLight3D.new()
	fill.rotation_degrees = Vector3(40, -70, 0)
	fill.light_energy = 0.6
	add_child(fill)

	var env := WorldEnvironment.new()
	var envres := Environment.new()
	envres.background_mode = Environment.BG_COLOR
	envres.background_color = Color(0, 0, 0, 0)
	envres.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	envres.ambient_light_color = Color(1, 1, 1)
	envres.ambient_light_energy = 1.0
	env.environment = envres
	add_child(env)

	var cam := Camera3D.new()
	add_child(cam)
	var b: Array[Vector3] = _bounds(model)
	var center: Vector3 = (b[0] + b[1]) * 0.5
	var size: Vector3 = b[1] - b[0]
	var max_dim: float = maxf(size.x, maxf(size.y, size.z))
	cam.position = center + Vector3(0, size.y * 0.3, max_dim * 2.0)
	cam.look_at(center)
	cam.current = true
	print("FRAMED max_dim=", max_dim)

	_start_server()

func _process(_delta: float) -> void:
	_poll_server()
	_drive_mouth()
	if not _fps_logged and (Time.get_ticks_msec() - _start_ms) >= 4000:
		_fps_logged = true
		print("FPS_AVG ", Engine.get_frames_per_second())

# ---------------------------------------------------------------- lipsync

func _start_server() -> void:
	server = TCPServer.new()
	var err: int = server.listen(PORT, "127.0.0.1")
	if err != OK:
		print("TCP_LISTEN_FAILED err=", err)
	else:
		print("TCP_LISTENING port=", PORT)

func _poll_server() -> void:
	if server == null:
		return
	if server.is_connection_available():
		var c: StreamPeerTCP = server.take_connection()
		if c != null:
			conn = c
			print("TCP_CONNECTED")
	if conn == null:
		return
	if conn.get_status() != StreamPeerTCP.STATUS_CONNECTED:
		conn = null
		return
	var avail: int = conn.get_available_bytes()
	while avail > 0:
		buffer += conn.get_utf8_string(avail)
		_drain_buffer()
		avail = conn.get_available_bytes()

func _drain_buffer() -> void:
	while true:
		var nl := buffer.find("\n")
		if nl == -1:
			break
		var line := buffer.substr(0, nl)
		buffer = buffer.substr(nl + 1)
		if line.strip_edges() != "":
			_handle_cue(line)

func _handle_cue(line: String) -> void:
	var data = JSON.parse_string(line)
	if data == null or not (data is Dictionary):
		return
	var d: Dictionary = data
	var type: String = str(d.get("type", ""))
	match type:
		"speak":
			var text: String = str(d.get("text", ""))
			var duration: float = float(d.get("duration", 1.0))
			var offset: float = float(d.get("offset", 0.0))
			var energy: Variant = d.get("energy", null)
			var visemes := _build_visemes(text, duration)
			if offset == 0.0:
				segments = []
				anchor = Time.get_ticks_msec() / 1000.0
			segments.append({'offset': offset, 'visemes': visemes, 'energy': energy, 'duration': duration})
			print("SPEAK len=", text.length(), " dur=", duration, " off=", offset, " visemes=", visemes.size())
		"stop":
			segments = []
			_clear_mouth()
			print("STOP")
		"screenshot":
			var name: String = str(d.get("name", "shot"))
			_take_screenshot(name)

func _take_screenshot(name: String) -> void:
	await RenderingServer.frame_post_draw
	var img: Image = get_viewport().get_texture().get_image()
	var p := "user://" + name + ".png"
	img.save_png(p)
	print("SCREENSHOT_SAVED ", ProjectSettings.globalize_path(p))

func _drive_mouth() -> void:
	var now := Time.get_ticks_msec() / 1000.0
	var t := now - anchor
	var seg := _segment_at(t)
	if seg.is_empty():
		_clear_mouth()
		return
	var local_t := t - float(seg['offset'])
	var m := _mouth_at(seg['visemes'], local_t)
	var energy := _interp_energy(seg['energy'], float(seg['duration']), local_t)
	var vis: String = str(m['viseme'])
	var open := 0.0
	if vis != 'neutral':
		var base: float = float(m['open'])
		if base <= 0.0:
			base = FALLBACK_OPEN
		open = base * (0.25 + 0.75 * energy)
	for v in BS_INDEX:
		var key: String = str(v)
		var val := open if key == vis else 0.0
		_set_mouth(key, val)

func _set_mouth(vis: String, val: float) -> void:
	if not BS_INDEX.has(vis):
		return
	var idx: int = int(BS_INDEX[vis])
	for fm: MeshInstance3D in face_meshes:
		if fm.get_blend_shape_count() > idx:
			fm.set_blend_shape_value(idx, val)

func _clear_mouth() -> void:
	for v in BS_INDEX:
		_set_mouth(str(v), 0.0)

func _segment_at(t: float) -> Dictionary:
	for s: Dictionary in segments:
		var off: float = float(s['offset'])
		var dur: float = float(s['duration'])
		if t >= off and t < off + dur:
			return s
	return {}

func _interp_energy(arr: Variant, duration: float, t: float) -> float:
	if arr == null or not (arr is Array) or (arr as Array).is_empty() or duration <= 0.0:
		return 1.0
	var a: Array = arr
	var n: int = a.size()
	var x: float = clampf(t / duration, 0.0, 1.0) * float(n)
	var idx: int = mini(n - 1, int(floorf(x)))
	var frac: float = x - floorf(x)
	var v0: float = float(a[idx])
	var v1: float = float(a[mini(n - 1, idx + 1)])
	return v0 + (v1 - v0) * frac

func _build_visemes(text: String, duration: float) -> Array:
	var events: Array = []
	var words := text.split(' ', false)
	if words.is_empty():
		return events
	var wdur := duration / float(words.size())
	var t := 0.0
	for word: String in words:
		var units := _vowel_units(word)
		if units.is_empty():
			events.append({'t0': t, 't1': t + wdur, 'viseme': 'aa', 'open': 0.35})
		else:
			var n := units.size()
			for k in n:
				var t0 := t + (float(k) / float(n)) * wdur
				var t1 := t + (float(k + 1) / float(n)) * wdur
				events.append({'t0': t0, 't1': t1, 'viseme': units[k], 'open': 0.55 + 0.12 * (1.0 if (k % 2) else 0.0)})
		t += wdur
	return events

func _vowel_units(word: String) -> Array[String]:
	var w := word.to_lower()
	var units: Array[String] = []
	var i := 0
	while i < w.length():
		var c := w[i]
		if VOWELS.find(c) == -1:
			i += 1
			continue
		if w.substr(i, 3) == "igh":
			units.append("ih")
			i += 3
			continue
		var two := w.substr(i, 2)
		if DIGRAPH.has(two):
			units.append(str(DIGRAPH[two]))
			i += 2
			continue
		units.append(str(VIS.get(c, "aa")))
		i += 1
	return units

func _mouth_at(events: Array, t: float) -> Dictionary:
	if events.is_empty():
		return {'viseme': 'neutral', 'open': 0.0}
	var lo := 0
	var hi := events.size() - 1
	var ans := -1
	while lo <= hi:
		var mid := (lo + hi) >> 1
		var t0: float = float(events[mid]['t0'])
		if t0 <= t:
			ans = mid
			lo = mid + 1
		else:
			hi = mid - 1
	if ans < 0:
		return {'viseme': 'neutral', 'open': 0.0}
	var e: Dictionary = events[ans]
	if t >= float(e['t1']):
		return {'viseme': 'neutral', 'open': 0.0}
	return {'viseme': e['viseme'], 'open': float(e['open'])}

# ---------------------------------------------------------------- scene utils

func _find_face_meshes(n: Node) -> void:
	if n is MeshInstance3D:
		if n.get_blend_shape_count() >= 44:
			face_meshes.append(n)
	for c: Node in n.get_children():
		_find_face_meshes(c)

func _count_bones(n: Node) -> int:
	var c := 0
	if n is Skeleton3D:
		c += n.get_bone_count()
	for ch in n.get_children():
		c += _count_bones(ch)
	return c

func _bounds(n: Node) -> Array[Vector3]:
	var minv := Vector3(INF, INF, INF)
	var maxv := Vector3(-INF, -INF, -INF)
	var meshes: Array[MeshInstance3D] = []
	_find_meshes(n, meshes)
	for mi: MeshInstance3D in meshes:
		var g: Transform3D = mi.global_transform
		var gaabb: AABB = g * mi.get_aabb()
		var lo: Vector3 = gaabb.position
		var hi: Vector3 = gaabb.position + gaabb.size
		minv = Vector3(minf(minv.x, lo.x), minf(minv.y, lo.y), minf(minv.z, lo.z))
		maxv = Vector3(maxf(maxv.x, hi.x), maxf(maxv.y, hi.y), maxf(maxv.z, hi.z))
	return [minv, maxv]

func _find_meshes(n: Node, out: Array[MeshInstance3D]) -> void:
	if n is MeshInstance3D:
		out.append(n)
	for c: Node in n.get_children():
		_find_meshes(c, out)
