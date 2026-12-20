import json
import threading
import time
import uuid
import webbrowser
from datetime import date, datetime
from pathlib import Path

import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from motores import MOTORES, ErroCota, gerar, motor_por_id

BASE = Path(__file__).parent
DADOS = BASE / "dados"
IMAGENS = DADOS / "imagens"
MODELOS = DADOS / "modelos"
HIST = DADOS / "historico.json"
CONFIG = BASE / "config.json"
for p in (IMAGENS, MODELOS):
    p.mkdir(parents=True, exist_ok=True)

trava = threading.Lock()
jobs = {}

app = FastAPI()


def ler_json(caminho, padrao):
    try:
        return json.loads(caminho.read_text(encoding="utf-8"))
    except Exception:
        return padrao


def salvar_json(caminho, dados):
    caminho.write_text(json.dumps(dados, ensure_ascii=False, indent=2), encoding="utf-8")


def geracoes_hoje():
    hoje = date.today().isoformat()
    return sum(1 for h in ler_json(HIST, []) if h["data"].startswith(hoje))


def executar(job_id, img_path, motor_id, opcoes):
    job = jobs[job_id]
    token = ler_json(CONFIG, {}).get("hf_token")
    fila = MOTORES if motor_id == "auto" else [motor_por_id(motor_id)]
    erros = []

    for motor in fila:
        job.update(status="rodando", motor=motor["nome"], msg=f"Conectando ao {motor['nome']}...")
        try:
            arq = gerar(
                motor, img_path, MODELOS / job_id, token, opcoes,
                log=lambda m: job.update(msg=m),
            )
            item = {
                "id": job_id,
                "imagem": f"/dados/imagens/{img_path.name}",
                "modelo": f"/dados/modelos/{arq.name}",
                "motor": motor["nome"],
                "data": datetime.now().isoformat(timespec="seconds"),
            }
            with trava:
                hist = ler_json(HIST, [])
                hist.insert(0, item)
                salvar_json(HIST, hist)
            job.update(status="ok", msg="Pronto!", item=item)
            return
        except ErroCota as e:
            erros.append(f"{motor['nome']}: cota esgotada")
            job.update(msg=f"{motor['nome']} sem cota, tentando o próximo...")
        except Exception as e:
            erros.append(f"{motor['nome']}: {str(e)[:200]}")
            job.update(msg=f"{motor['nome']} falhou, tentando o próximo...")

    job.update(status="erro", msg=" | ".join(erros) or "Falhou")


@app.get("/api/motores")
def listar_motores():
    return [{"id": m["id"], "nome": m["nome"], "qualidade": m["qualidade"]} for m in MOTORES]


@app.get("/api/status")
def status():
    cfg = ler_json(CONFIG, {})
    return {"token": bool(cfg.get("hf_token")), "hoje": geracoes_hoje()}


@app.post("/api/token")
def salvar_token(token: str = Form("")):
    cfg = ler_json(CONFIG, {})
    cfg["hf_token"] = token.strip()
    salvar_json(CONFIG, cfg)
    return {"ok": True}


@app.post("/api/gerar")
async def api_gerar(
    imagem: UploadFile = File(...),
    motor: str = Form("auto"),
    resolucao: str = Form("1024"),
    textura: int = Form(2048),
):
    if motor != "auto" and not motor_por_id(motor):
        raise HTTPException(400, "Motor inválido")
    job_id = uuid.uuid4().hex[:12]
    ext = Path(imagem.filename or "img.png").suffix.lower() or ".png"
    img_path = IMAGENS / f"{job_id}{ext}"
    img_path.write_bytes(await imagem.read())
    jobs[job_id] = {"status": "fila", "msg": "Na fila...", "inicio": time.time()}
    opcoes = {"resolucao": resolucao, "textura": textura}
    threading.Thread(target=executar, args=(job_id, img_path, motor, opcoes), daemon=True).start()
    return {"job": job_id}


@app.get("/api/job/{job_id}")
def ver_job(job_id: str):
    job = jobs.get(job_id)
    if not job:
        raise HTTPException(404)
    return {**job, "tempo": int(time.time() - job["inicio"])}


@app.get("/api/historico")
def historico():
    return ler_json(HIST, [])


@app.delete("/api/historico/{item_id}")
def apagar(item_id: str):
    with trava:
        hist = ler_json(HIST, [])
        for h in [h for h in hist if h["id"] == item_id]:
            for chave in ("imagem", "modelo"):
                (BASE / h[chave].lstrip("/")).unlink(missing_ok=True)
        salvar_json(HIST, [h for h in hist if h["id"] != item_id])
    return {"ok": True}


app.mount("/dados", StaticFiles(directory=DADOS), name="dados")
app.mount("/static", StaticFiles(directory=BASE / "static"), name="static")


@app.get("/")
def index():
    return FileResponse(BASE / "static" / "index.html")


if __name__ == "__main__":
    threading.Timer(1.5, lambda: webbrowser.open("http://127.0.0.1:8765")).start()
    uvicorn.run(app, host="127.0.0.1", port=8765, log_level="warning")
