"""DockerLens — FastAPI application with Docker management APIs."""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from typing import Any

import click
import docker
import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Request, Query
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.templating import Jinja2Templates

from dockerlens import __version__

BASE_DIR = Path(__file__).parent
STATIC_DIR = BASE_DIR / "static"
TEMPLATES_DIR = BASE_DIR / "templates"

app = FastAPI(title="DockerLens", version=__version__)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")
templates = Jinja2Templates(directory=str(TEMPLATES_DIR))

# Docker client — lazy init
_docker: docker.DockerClient | None = None


def get_docker() -> docker.DockerClient:
    global _docker
    if _docker is None:
        docker_host = os.environ.get("DOCKER_HOST")
        if docker_host:
            _docker = docker.DockerClient(base_url=docker_host, timeout=10)
        else:
            # Try common socket locations
            for sock in [
                "unix:///var/run/docker.sock",
                f"unix://{Path.home()}/.docker/run/docker.sock",
                f"unix://{Path.home()}/Library/Containers/com.docker.docker/Data/docker.raw.sock",
            ]:
                try:
                    _docker = docker.DockerClient(base_url=sock, timeout=5)
                    _docker.ping()
                    break
                except Exception:
                    _docker = None
            if _docker is None:
                raise docker.errors.DockerException(
                    "Cannot connect to Docker. Is Docker running? "
                    "Try: dockerlens --docker-host unix:///path/to/docker.sock"
                )
    return _docker


def _docker_available() -> bool:
    """Check if Docker is reachable."""
    try:
        get_docker()
        return True
    except Exception:
        return False


# ─── Pages ───

@app.get("/", response_class=HTMLResponse)
async def index(request: Request):
    return templates.TemplateResponse(
        request=request,
        name="index.html",
        context={"version": __version__},
    )


# ─── Overview ───

@app.get("/api/overview")
async def overview():
    try:
        d = get_docker()
    except Exception as e:
        return JSONResponse({
            "error": str(e),
            "docker_available": False,
            "containers": {"total": 0, "running": 0, "stopped": 0},
            "images": {"total": 0},
            "volumes": {"total": 0},
            "networks": {"total": 0},
            "docker_version": "not connected",
        })

    try:
        containers = d.containers.list(all=True)
        images = d.images.list()
        volumes = d.volumes.list()
        networks = d.networks.list()

        running = sum(1 for c in containers if c.status == "running")
        stopped = sum(1 for c in containers if c.status != "running")

        return JSONResponse({
            "docker_available": True,
            "containers": {"total": len(containers), "running": running, "stopped": stopped},
            "images": {"total": len(images)},
            "volumes": {"total": len(volumes)},
            "networks": {"total": len(networks)},
            "docker_version": d.version().get("Version", "?"),
        })
    except Exception as e:
        return JSONResponse({"error": str(e)}, status_code=500)


# ─── Containers ───

def _container_info(c) -> dict:
    """Extract container info dict."""
    ports = {}
    try:
        port_data = c.attrs.get("NetworkSettings", {}).get("Ports", {}) or {}
        for container_port, bindings in port_data.items():
            if bindings:
                host_ports = [f"{b.get('HostIp', '')}:{b['HostPort']}" for b in bindings if b.get("HostPort")]
                if host_ports:
                    ports[container_port] = host_ports
    except Exception:
        pass

    created = c.attrs.get("Created", "")
    image_tags = []
    try:
        image_tags = c.image.tags if c.image else []
    except Exception:
        pass

    return {
        "id": c.short_id,
        "full_id": c.id,
        "name": c.name,
        "status": c.status,
        "image": image_tags[0] if image_tags else c.attrs.get("Config", {}).get("Image", "?"),
        "created": created,
        "ports": ports,
        "state": c.attrs.get("State", {}),
        "labels": c.labels or {},
        "command": c.attrs.get("Config", {}).get("Cmd"),
    }


@app.get("/api/containers")
async def list_containers(all: bool = True):
    d = get_docker()
    try:
        containers = d.containers.list(all=all)
        return JSONResponse([_container_info(c) for c in containers])
    except Exception as e:
        return JSONResponse({"error": str(e)}, status_code=500)


@app.get("/api/containers/{container_id}")
async def inspect_container(container_id: str):
    d = get_docker()
    try:
        c = d.containers.get(container_id)
        info = _container_info(c)
        info["env"] = c.attrs.get("Config", {}).get("Env", [])
        info["mounts"] = c.attrs.get("Mounts", [])
        info["network"] = c.attrs.get("NetworkSettings", {}).get("Networks", {})
        return JSONResponse(info)
    except docker.errors.NotFound:
        return JSONResponse({"error": "Container not found"}, status_code=404)
    except Exception as e:
        return JSONResponse({"error": str(e)}, status_code=500)


@app.post("/api/containers/{container_id}/{action}")
async def container_action(container_id: str, action: str):
    d = get_docker()
    try:
        c = d.containers.get(container_id)
        if action == "start":
            c.start()
        elif action == "stop":
            c.stop(timeout=10)
        elif action == "restart":
            c.restart(timeout=10)
        elif action == "pause":
            c.pause()
        elif action == "unpause":
            c.unpause()
        elif action == "kill":
            c.kill()
        elif action == "remove":
            c.remove(force=True)
            return JSONResponse({"ok": True, "message": f"Container {container_id} removed"})
        else:
            return JSONResponse({"error": f"Unknown action: {action}"}, status_code=400)

        c.reload()
        return JSONResponse({"ok": True, "status": c.status})
    except docker.errors.NotFound:
        return JSONResponse({"error": "Container not found"}, status_code=404)
    except Exception as e:
        return JSONResponse({"error": str(e)}, status_code=500)


@app.get("/api/containers/{container_id}/stats")
async def container_stats(container_id: str):
    d = get_docker()
    try:
        c = d.containers.get(container_id)
        stats = c.stats(stream=False)
        return JSONResponse(_parse_stats(stats))
    except docker.errors.NotFound:
        return JSONResponse({"error": "Container not found"}, status_code=404)
    except Exception as e:
        return JSONResponse({"error": str(e)}, status_code=500)


def _parse_stats(stats: dict) -> dict:
    """Parse Docker stats into human-readable format."""
    # CPU
    cpu_delta = stats["cpu_stats"]["cpu_usage"]["total_usage"] - \
                stats["precpu_stats"]["cpu_usage"]["total_usage"]
    system_delta = stats["cpu_stats"].get("system_cpu_usage", 0) - \
                   stats["precpu_stats"].get("system_cpu_usage", 0)
    online_cpus = stats["cpu_stats"].get("online_cpus", 1)
    cpu_pct = 0.0
    if system_delta > 0:
        cpu_pct = (cpu_delta / system_delta) * online_cpus * 100.0

    # Memory
    mem_usage = stats["memory_stats"].get("usage", 0)
    mem_limit = stats["memory_stats"].get("limit", 1)
    mem_pct = (mem_usage / mem_limit) * 100.0 if mem_limit else 0

    # Network
    net_rx = 0
    net_tx = 0
    for iface, data in (stats.get("networks") or {}).items():
        net_rx += data.get("rx_bytes", 0)
        net_tx += data.get("tx_bytes", 0)

    # Block I/O
    blk_read = 0
    blk_write = 0
    for entry in (stats.get("blkio_stats", {}).get("io_service_bytes_recursive") or []):
        if entry["op"] == "read":
            blk_read += entry["value"]
        elif entry["op"] == "write":
            blk_write += entry["value"]

    return {
        "cpu_pct": round(cpu_pct, 2),
        "mem_usage": mem_usage,
        "mem_limit": mem_limit,
        "mem_pct": round(mem_pct, 2),
        "net_rx": net_rx,
        "net_tx": net_tx,
        "blk_read": blk_read,
        "blk_write": blk_write,
        "pids": stats.get("pids_stats", {}).get("current", 0),
    }


@app.get("/api/containers/{container_id}/logs")
async def container_logs(container_id: str, tail: int = 200, since: int = 0):
    d = get_docker()
    try:
        c = d.containers.get(container_id)
        kwargs = {"tail": tail, "timestamps": True}
        if since:
            kwargs["since"] = since
        logs = c.logs(**kwargs).decode("utf-8", errors="replace")
        return JSONResponse({"logs": logs})
    except docker.errors.NotFound:
        return JSONResponse({"error": "Container not found"}, status_code=404)
    except Exception as e:
        return JSONResponse({"error": str(e)}, status_code=500)


# ─── Images ───

@app.get("/api/images")
async def list_images():
    d = get_docker()
    try:
        images = d.images.list()
        result = []
        for img in images:
            result.append({
                "id": img.short_id.replace("sha256:", ""),
                "full_id": img.id,
                "tags": img.tags,
                "size": img.attrs.get("Size", 0),
                "created": img.attrs.get("Created", ""),
            })
        return JSONResponse(result)
    except Exception as e:
        return JSONResponse({"error": str(e)}, status_code=500)


@app.delete("/api/images/{image_id}")
async def remove_image(image_id: str, force: bool = False):
    d = get_docker()
    try:
        d.images.remove(image_id, force=force)
        return JSONResponse({"ok": True})
    except docker.errors.ImageNotFound:
        return JSONResponse({"error": "Image not found"}, status_code=404)
    except Exception as e:
        return JSONResponse({"error": str(e)}, status_code=500)


# ─── Volumes ───

@app.get("/api/volumes")
async def list_volumes():
    d = get_docker()
    try:
        volumes = d.volumes.list()
        return JSONResponse([{
            "name": v.name,
            "driver": v.attrs.get("Driver", ""),
            "mountpoint": v.attrs.get("Mountpoint", ""),
            "created": v.attrs.get("CreatedAt", ""),
            "labels": v.attrs.get("Labels") or {},
        } for v in volumes])
    except Exception as e:
        return JSONResponse({"error": str(e)}, status_code=500)


@app.delete("/api/volumes/{volume_name}")
async def remove_volume(volume_name: str, force: bool = False):
    d = get_docker()
    try:
        v = d.volumes.get(volume_name)
        v.remove(force=force)
        return JSONResponse({"ok": True})
    except docker.errors.NotFound:
        return JSONResponse({"error": "Volume not found"}, status_code=404)
    except Exception as e:
        return JSONResponse({"error": str(e)}, status_code=500)


# ─── Networks ───

@app.get("/api/networks")
async def list_networks():
    d = get_docker()
    try:
        networks = d.networks.list()
        return JSONResponse([{
            "id": n.short_id,
            "name": n.name,
            "driver": n.attrs.get("Driver", ""),
            "scope": n.attrs.get("Scope", ""),
            "internal": n.attrs.get("Internal", False),
            "containers": list((n.attrs.get("Containers") or {}).keys()),
        } for n in networks])
    except Exception as e:
        return JSONResponse({"error": str(e)}, status_code=500)


# ─── WebSocket: Log Streaming ───

@app.websocket("/ws/logs/{container_id}")
async def ws_logs(websocket: WebSocket, container_id: str):
    await websocket.accept()
    d = get_docker()
    try:
        c = d.containers.get(container_id)
        log_stream = c.logs(stream=True, follow=True, tail=100, timestamps=True)

        loop = asyncio.get_event_loop()

        async def stream_logs():
            for chunk in log_stream:
                line = chunk.decode("utf-8", errors="replace")
                await websocket.send_text(json.dumps({"type": "log", "data": line}))

        task = asyncio.create_task(loop.run_in_executor(None, lambda: None))

        # Stream in executor to avoid blocking
        def _read_logs():
            for chunk in log_stream:
                return chunk
            return None

        while True:
            try:
                chunk = await asyncio.wait_for(
                    loop.run_in_executor(None, _read_logs),
                    timeout=30
                )
                if chunk:
                    line = chunk.decode("utf-8", errors="replace")
                    await websocket.send_text(json.dumps({"type": "log", "data": line}))
                else:
                    await asyncio.sleep(0.5)
            except asyncio.TimeoutError:
                await websocket.send_text(json.dumps({"type": "ping"}))
            except WebSocketDisconnect:
                break

    except WebSocketDisconnect:
        pass
    except Exception as e:
        try:
            await websocket.send_text(json.dumps({"type": "error", "message": str(e)}))
        except Exception:
            pass


# ─── WebSocket: Container Exec Terminal ───

@app.websocket("/ws/exec/{container_id}")
async def ws_exec(websocket: WebSocket, container_id: str):
    await websocket.accept()
    d = get_docker()
    sock = None
    try:
        c = d.containers.get(container_id)

        # Create exec instance
        exec_id = d.api.exec_create(
            c.id,
            cmd="/bin/sh",
            stdin=True,
            tty=True,
            stdout=True,
            stderr=True,
        )

        # Start exec with socket
        sock = d.api.exec_start(exec_id, socket=True, tty=True)
        raw = sock._sock

        await websocket.send_text(json.dumps({
            "type": "connected",
            "message": f"Shell opened in {c.name}",
        }))

        loop = asyncio.get_event_loop()

        async def read_from_container():
            while True:
                try:
                    data = await loop.run_in_executor(None, lambda: raw.recv(4096))
                    if data:
                        await websocket.send_text(json.dumps({
                            "type": "output",
                            "data": data.decode("utf-8", errors="replace"),
                        }))
                    else:
                        break
                except Exception:
                    break

        reader = asyncio.create_task(read_from_container())

        try:
            while True:
                msg = await websocket.receive_text()
                parsed = json.loads(msg)
                if parsed.get("type") == "input":
                    await loop.run_in_executor(
                        None,
                        lambda d=parsed["data"]: raw.sendall(d.encode("utf-8"))
                    )
                elif parsed.get("type") == "resize":
                    d.api.exec_resize(
                        exec_id,
                        height=parsed.get("rows", 24),
                        width=parsed.get("cols", 80),
                    )
        except WebSocketDisconnect:
            pass
        finally:
            reader.cancel()

    except WebSocketDisconnect:
        pass
    except Exception as e:
        try:
            await websocket.send_text(json.dumps({
                "type": "error",
                "message": str(e),
            }))
        except Exception:
            pass
    finally:
        if sock:
            try:
                sock.close()
            except Exception:
                pass


# ─── WebSocket: Stats Streaming ───

@app.websocket("/ws/stats/{container_id}")
async def ws_stats(websocket: WebSocket, container_id: str):
    await websocket.accept()
    d = get_docker()
    try:
        c = d.containers.get(container_id)
        stats_stream = c.stats(stream=True, decode=True)

        loop = asyncio.get_event_loop()

        def _next_stat():
            return next(stats_stream, None)

        while True:
            try:
                stats = await asyncio.wait_for(
                    loop.run_in_executor(None, _next_stat),
                    timeout=10
                )
                if stats:
                    await websocket.send_text(json.dumps({
                        "type": "stats",
                        "data": _parse_stats(stats),
                    }))
                else:
                    break
            except asyncio.TimeoutError:
                await websocket.send_text(json.dumps({"type": "ping"}))
            except WebSocketDisconnect:
                break

    except WebSocketDisconnect:
        pass
    except Exception as e:
        try:
            await websocket.send_text(json.dumps({"type": "error", "message": str(e)}))
        except Exception:
            pass


# ─── CLI ───

def main():
    """Launch DockerLens server."""
    @click.command()
    @click.option("--host", "-h", default="0.0.0.0", help="Bind address")
    @click.option("--port", "-p", default=7420, help="Port number")
    @click.option("--reload", "-r", is_flag=True, help="Auto-reload on changes")
    @click.option("--docker-host", default=None, help="Docker host URL")
    @click.version_option(__version__, prog_name="dockerlens")
    def run(host: str, port: int, reload: bool, docker_host: str | None):
        """DockerLens — Lightweight Docker Management Dashboard."""
        if docker_host:
            os.environ["DOCKER_HOST"] = docker_host

        print(f"""
  \033[38;5;39m╔══════════════════════════════════════════════════╗
  ║                                                  ║
  ║   \033[1;38;5;45m🐳 DockerLens\033[0;38;5;39m v{__version__:<33s}║
  ║   \033[38;5;252mLightweight Docker Management Dashboard\033[38;5;39m       ║
  ║                                                  ║
  ║   \033[1;38;5;252mOpen:\033[0;38;5;39m  http://{(host if host != '0.0.0.0' else 'localhost')}:{port:<23d}║
  ║                                                  ║
  ╚══════════════════════════════════════════════════╝\033[0m
        """)
        uvicorn.run(
            "dockerlens.app:app",
            host=host,
            port=port,
            reload=reload,
            log_level="info",
        )

    run()


if __name__ == "__main__":
    main()
