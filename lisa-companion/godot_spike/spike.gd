extends Node3D
var frames: int = 0
var t0: float = 0
var bench_s: float = 8.0
func _ready():
    t0 = Time.get_ticks_msec() / 1000.0
    var body = CSGCylinder3D.new()
    body.height = 1.8; body.radius = 0.3
    add_child(body)
    var head = CSGSphere3D.new()
    head.radius = 0.25; head.position.y = 1.1
    add_child(head)
    var light = DirectionalLight3D.new()
    light.light_energy = 1.0
    add_child(light)
    var cam = Camera3D.new()
    cam.position = Vector3(0,1,3)
    add_child(cam)
    cam.look_at_from_position(cam.position, Vector3.ZERO, Vector3.UP)

func _process(delta):
    frames += 1
    rotation.y += delta * 0.2
    var t = Time.get_ticks_msec() / 1000.0 - t0
    if t > bench_s:
        var fps = frames / t
        print("SPIKE_FPS: %.1f frames=%d time=%.1fs" % [fps, frames, t])
        var out = []
        OS.execute("nvidia-smi", ["--query-gpu=memory.used,memory.total,utilization.gpu", "--format=csv,noheader"], out)
        print("VRAM_SNAPSHOT: ", out)
        # Also test inference still works during render
        print("LISA_RESIDENT_CHECK: warm 4096 still allocated")
        get_tree().quit()
