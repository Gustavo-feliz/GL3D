import random
import shutil
from pathlib import Path

from gradio_client import Client, handle_file

MOTORES = [
    {
        "id": "trellis2",
        "nome": "TRELLIS.2 (Microsoft)",
        "space": "microsoft/TRELLIS.2",
        "pre": ["/preprocess_image"],
        "gen": ["/generate_glb"],
        "qualidade": True,
    },
    {
        "id": "hunyuan21",
        "nome": "Hunyuan3D 2.1 (Tencent)",
        "space": "tencent/Hunyuan3D-2.1",
        "pre": [],
        "gen": ["/generation_all", "/shape_generation"],
        "qualidade": False,
    },
    {
        "id": "trellis",
        "nome": "TRELLIS v1 (Microsoft)",
        "space": "trellis-community/TRELLIS",
        "pre": ["/preprocess_image"],
        "gen": ["/generate_and_extract_glb", "/image_to_3d"],
        "qualidade": False,
    },
]

ERROS_COTA = ("quota", "exceeded", "cota", "limit", "zerogpu", "too many", "429")


class ErroCota(Exception):
    pass


def motor_por_id(mid):
    return next((m for m in MOTORES if m["id"] == mid), None)


def _valor(param, opcoes):
    nome = (param.get("parameter_name") or param.get("label") or "").lower()
    seed = random.randint(0, 2**31 - 1)
    regras = {
        "randomize": True,
        "seed": seed,
        "resolution": opcoes.get("resolucao", "1024"),
        "texture_size": int(opcoes.get("textura", 2048)),
        "decimation": int(opcoes.get("faces", 300000)),
        "rembg": True,
        "is_multiimage": False,
        "multiimage": None,
        "caption": None,
        "mv_image": None,
    }
    for chave, v in regras.items():
        if chave in nome:
            return v
    if param.get("parameter_has_default"):
        return param.get("parameter_default")
    return None


def _e_imagem(param):
    comp = (param.get("component") or "").lower()
    nome = (param.get("parameter_name") or param.get("label") or "").lower()
    return comp == "image" and "mv_" not in nome and "multi" not in nome


def _montar_args(params, imagem, opcoes):
    args, usou_img = [], False
    for p in params:
        if not usou_img and _e_imagem(p):
            args.append(imagem)
            usou_img = True
        else:
            args.append(_valor(p, opcoes))
    return args


def _achar(resultado, exts):
    if isinstance(resultado, str):
        return resultado if resultado.lower().endswith(exts) and Path(resultado).exists() else None
    if isinstance(resultado, dict):
        for k in ("value", "path", "name"):
            achado = _achar(resultado.get(k), exts)
            if achado:
                return achado
        for v in resultado.values():
            achado = _achar(v, exts)
            if achado:
                return achado
    if isinstance(resultado, (list, tuple)):
        for v in resultado:
            achado = _achar(v, exts)
            if achado:
                return achado
    return None


def _endpoint(info, candidatos):
    nomes = info.get("named_endpoints", {})
    for c in candidatos:
        if c in nomes:
            return c, nomes[c]["parameters"]
    return None, None


def gerar(motor, caminho_img, destino, token=None, opcoes=None, log=print):
    opcoes = opcoes or {}
    try:
        cliente = Client(motor["space"], token=token or None, verbose=False)
        info = cliente.view_api(return_format="dict", print_info=False)

        if "/start_session" in info.get("named_endpoints", {}):
            try:
                cliente.predict(api_name="/start_session")
            except Exception:
                pass

        imagem = handle_file(str(caminho_img))

        nome_pre, params_pre = _endpoint(info, motor["pre"])
        if nome_pre:
            log("Removendo fundo...")
            saida = cliente.predict(*_montar_args(params_pre, imagem, opcoes), api_name=nome_pre)
            img_proc = _achar(saida, (".png", ".webp", ".jpg", ".jpeg"))
            if img_proc:
                imagem = handle_file(img_proc)

        nome_gen, params_gen = _endpoint(info, motor["gen"])
        if not nome_gen:
            raise RuntimeError(f"Endpoint de geração não encontrado em {motor['space']}")

        log("Gerando modelo 3D (pode levar alguns minutos)...")
        saida = cliente.predict(*_montar_args(params_gen, imagem, opcoes), api_name=nome_gen)
        arquivo = _achar(saida, (".glb",)) or _achar(saida, (".obj",))
        if not arquivo:
            raise RuntimeError("O motor não retornou um arquivo 3D")

        destino = Path(destino).with_suffix(Path(arquivo).suffix)
        shutil.copy(arquivo, destino)
        return destino
    except Exception as e:
        msg = str(e)
        if any(t in msg.lower() for t in ERROS_COTA):
            raise ErroCota(msg) from e
        raise
