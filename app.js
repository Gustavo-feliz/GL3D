import { Client, handle_file } from "./lib/gradio-browser.js";

const COLAB = { id: "colab", nome: "Meu Colab (Hunyuan3D-2)", colab: true, pre: [], gen: ["/generation_all", "/shape_generation"] };
const MOTORES = [
  { id: "trellis2", pro: true, nome: "TRELLIS.2 (Microsoft) — só HF PRO", space: "microsoft/TRELLIS.2", pre: ["/preprocess_image"], gen: ["/generate_glb"] },
  { id: "hunyuan21", nome: "Hunyuan3D 2.1 (Tencent)", space: "tencent/Hunyuan3D-2.1", pre: [], gen: ["/generation_all", "/shape_generation"] },
  { id: "trellis", nome: "TRELLIS v1 (Microsoft)", space: "trellis-community/TRELLIS", pre: ["/preprocess_image"], gen: ["/generate_and_extract_glb", "/image_to_3d"] },
];
const ERROS_COTA = ["quota", "exceeded", "limit", "zerogpu", "too many", "429"];

const $ = (s) => document.querySelector(s);
const mv = $("#mv");
let arquivo = null, atual = null, argila = false, texturas = [], urlAtual = null;

/* ---------- IndexedDB ---------- */
const db = await new Promise((ok, erro) => {
  const r = indexedDB.open("gl3d", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("itens", { keyPath: "id" });
  r.onsuccess = () => ok(r.result);
  r.onerror = () => erro(r.error);
});
const tx = (modo, fn) => new Promise((ok, erro) => {
  const t = db.transaction("itens", modo), s = t.objectStore("itens");
  const req = fn(s);
  t.oncomplete = () => ok(req?.result);
  t.onerror = () => erro(t.error);
});
const listar = async () => (await tx("readonly", (s) => s.getAll())).sort((a, b) => b.data.localeCompare(a.data));
const salvar = (item) => tx("readwrite", (s) => s.put(item));
const apagar = (id) => tx("readwrite", (s) => s.delete(id));

/* ---------- Token ---------- */
const ler = (k) => { try { return localStorage.getItem(k) || ""; } catch { return ""; } };
const gravar = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
const lerToken = () => ler("hf_token");
const lerColab = () => ler("colab_url").replace(/\/+$/, "");

/* ---------- Motores ---------- */
function valor(p, op) {
  const nome = (p.parameter_name || p.label || "").toLowerCase();
  const regras = [
    ["randomize", true], ["seed", Math.floor(Math.random() * 2 ** 31)],
    ["resolution", op.resolucao], ["texture_size", Number(op.textura)],
    ["decimation", 300000], ["rembg", true], ["is_multiimage", false],
    ["multiimage", null], ["caption", null], ["mv_image", null],
  ];
  for (const [chave, v] of regras) if (nome.includes(chave)) return v;
  return p.parameter_has_default ? p.parameter_default : null;
}
const eImagem = (p) => {
  const nome = (p.parameter_name || p.label || "").toLowerCase();
  return (p.component || "").toLowerCase() === "image" && !nome.includes("mv_") && !nome.includes("multi");
};
function montarArgs(params, imagem, op) {
  let usou = false;
  return params.map((p) => (!usou && eImagem(p) ? ((usou = true), imagem) : valor(p, op)));
}
function achar(v, exts) {
  if (!v) return null;
  if (typeof v === "string") return exts.some((e) => v.toLowerCase().split("?")[0].endsWith(e)) ? { url: v } : null;
  if (Array.isArray(v)) { for (const x of v) { const a = achar(x, exts); if (a) return a; } return null; }
  if (typeof v === "object") {
    const nome = (v.orig_name || v.path || v.url || "").toLowerCase();
    if ((v.url || v.path) && exts.some((e) => nome.endsWith(e))) return v;
    for (const x of Object.values(v)) { const a = achar(x, exts); if (a) return a; }
  }
  return null;
}
function todos(v, exts, acc = []) {
  if (!v) return acc;
  if (typeof v === "string") { if (exts.some((e) => v.toLowerCase().split("?")[0].endsWith(e))) acc.push({ url: v }); return acc; }
  if (Array.isArray(v)) { v.forEach((x) => todos(x, exts, acc)); return acc; }
  if (typeof v === "object") {
    const nome = (v.orig_name || v.path || v.url || "").toLowerCase();
    if ((v.url || v.path) && exts.some((e) => nome.endsWith(e))) { acc.push(v); return acc; }
    Object.values(v).forEach((x) => todos(x, exts, acc));
  }
  return acc;
}
const endpoint = (info, cands) => {
  const n = info.named_endpoints || {};
  const c = cands.find((x) => n[x]);
  return c ? [c, n[c].parameters] : [null, null];
};

async function rodar(cliente, nome, args, log) {
  let dados = null;
  for await (const ev of cliente.submit(nome, args)) {
    if (ev.type === "status") {
      if (ev.stage === "error") throw new Error(ev.message || "Erro no servidor");
      if (ev.stage === "pending" && ev.position != null) log(`Na fila do servidor: posição ${ev.position + 1}`);
    }
    if (ev.type === "data") dados = ev.data;
  }
  return dados;
}

async function gerar(motor, img, op, log) {
  const token = motor.colab ? "" : lerToken();
  const alvo = motor.colab ? lerColab() : motor.space;
  if (!alvo) throw new Error("Cole o link do Colab em Configurações");
  const cliente = await Client.connect(alvo, { events: ["data", "status"], ...(token ? { token } : {}) });
  const info = await cliente.view_api();
  if (info.named_endpoints?.["/start_session"]) { try { await cliente.predict("/start_session", []); } catch {} }

  let imagem = handle_file(img);
  const [nPre, pPre] = endpoint(info, motor.pre);
  if (nPre) {
    log("Removendo fundo...");
    const saida = await rodar(cliente, nPre, montarArgs(pPre, imagem, op), log);
    const proc = achar(saida, [".png", ".webp", ".jpg", ".jpeg"]);
    if (proc) imagem = proc;
  }

  const [nGen, pGen] = endpoint(info, motor.gen);
  if (!nGen) throw new Error("API do motor mudou (endpoint não encontrado)");
  log("Gerando modelo 3D...");
  const saida = await rodar(cliente, nGen, montarArgs(pGen, imagem, op), log);
  const glbs = todos(saida, [".glb"]);
  const arq = glbs.find((g) => /textured/i.test(g.orig_name || g.path || g.url || "")) || glbs[glbs.length - 1];
  if (!arq) throw new Error("O motor não retornou um .glb");

  log("Baixando modelo...");
  const resp = await fetch(arq.url, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
  if (!resp.ok) throw new Error(`Falha ao baixar o modelo (${resp.status})`);
  return resp.blob();
}

/* ---------- Interface ---------- */
function seg(id) {
  const el = $(id);
  el.onclick = (e) => { if (e.target.dataset.v) { [...el.children].forEach((b) => b.classList.remove("on")); e.target.classList.add("on"); } };
  return () => el.querySelector(".on").dataset.v;
}
const qual = seg("#qual"), tex = seg("#tex");

$("#motor").insertAdjacentHTML("beforeend", `<option value="colab">${COLAB.nome}</option>`);
MOTORES.forEach((m) => $("#motor").insertAdjacentHTML("beforeend", `<option value="${m.id}">${m.nome}</option>`));
$("#motor").onchange = () => { $("#campoQual").style.display = $("#motor").value === "trellis2" ? "" : "none"; };
$("#motor").onchange();

async function status() {
  const hoje = new Date().toLocaleDateString("sv");
  const n = (await listar()).filter((i) => i.data.startsWith(hoje)).length;
  $("#hoje").textContent = `Hoje: ${n} geraç${n === 1 ? "ão" : "ões"}`;
  $("#abrirToken").textContent = `Configurações ${lerToken() ? "· HF ✓" : ""}${lerColab() ? " · Colab ✓" : ""}`.trim();
  if (!lerToken() && !lerColab()) $("#abrirToken").textContent = "⚠ Configurações";
}

function escolher(f) {
  if (!f || !f.type.startsWith("image/")) return;
  arquivo = f;
  $("#drop").innerHTML = `<img src="${URL.createObjectURL(f)}">`;
  $("#gerar").disabled = false;
}
$("#drop").onclick = () => $("#arquivo").click();
$("#arquivo").onchange = (e) => escolher(e.target.files[0]);
["dragover", "dragenter"].forEach((t) => $("#drop").addEventListener(t, (e) => { e.preventDefault(); $("#drop").classList.add("over"); }));
["dragleave", "drop"].forEach((t) => $("#drop").addEventListener(t, (e) => { e.preventDefault(); $("#drop").classList.remove("over"); }));
$("#drop").addEventListener("drop", (e) => escolher(e.dataTransfer.files[0]));
document.addEventListener("paste", (e) => { const f = [...e.clipboardData.files][0]; if (f) escolher(f); });

$("#gerar").onclick = async () => {
  if (!arquivo) return;
  if (!lerToken() && !lerColab()) { $("#modal").classList.add("on"); $("#prog").className = "erro"; $("#prog").textContent = "Configure o token do Hugging Face ou o link do Colab antes de gerar."; return; }
  const op = { resolucao: qual(), textura: tex() };
  const escolha = $("#motor").value;
  const todosMotores = [COLAB, ...MOTORES];
  const fila = escolha === "auto"
    ? [...(lerColab() ? [COLAB] : []), ...(lerToken() ? MOTORES.filter((m) => !m.pro) : [])]
    : todosMotores.filter((m) => m.id === escolha);
  const inicio = Date.now();
  let msgAtual = "Conectando...";
  const log = (m) => { msgAtual = m; };
  const relogio = setInterval(() => {
    const t = `${msgAtual} (${Math.round((Date.now() - inicio) / 1000)}s)`;
    $("#prog").textContent = t; $("#cMsg").textContent = t;
  }, 500);

  $("#gerar").disabled = true; $("#prog").className = "";
  $("#carregando").classList.add("on"); $("#vazio").style.display = "none";

  const erros = [];
  let item = null;
  for (const motor of fila) {
    log(`Conectando ao ${motor.nome}...`);
    try {
      const glb = await gerar(motor, arquivo, op, log);
      item = { id: crypto.randomUUID(), imagem: arquivo, glb, motor: motor.nome, data: new Date().toLocaleString("sv").replace(" ", "T") };
      await salvar(item);
      break;
    } catch (e) {
      let msg = String(e?.message || e);
      if (motor.colab && /fetch|network|metadata|connect/i.test(msg)) msg = "Colab desligado ou link expirado — rode o notebook de novo e cole o link novo";
      const cota = ERROS_COTA.some((t) => msg.toLowerCase().includes(t));
      erros.push(`${motor.nome}: ${msg.slice(0, 220)}`);
      log(`${motor.nome} ${cota ? "sem cota" : "falhou"}, tentando o próximo...`);
    }
  }

  clearInterval(relogio);
  $("#carregando").classList.remove("on"); $("#gerar").disabled = false;
  if (item) {
    $("#prog").textContent = `Pronto em ${Math.round((Date.now() - inicio) / 1000)}s com ${item.motor}`;
    await carregarHist(); abrir(item);
  } else {
    $("#prog").className = "erro"; $("#prog").innerHTML = (erros.length ? erros : ["Falhou"]).map((e) => `• ${e.replace(/</g, "&lt;")}`).join("<br>");
    if (!atual) $("#vazio").style.display = "";
  }
  status();
};

function abrir(item) {
  atual = item; argila = false; $("#bArgila").classList.remove("on");
  if (urlAtual) URL.revokeObjectURL(urlAtual);
  urlAtual = URL.createObjectURL(item.glb);
  mv.src = urlAtual;
  $("#bBaixar").href = urlAtual;
  $("#bBaixar").download = `modelo-${item.data.replace(/[:T]/g, "-")}.glb`;
  $("#vazio").style.display = "none";
  document.querySelectorAll(".item").forEach((e) => e.classList.toggle("ativo", e.dataset.id === item.id));
}

const miniaturas = [];
async function carregarHist() {
  const h = await listar();
  miniaturas.splice(0).forEach(URL.revokeObjectURL);
  $("#hist").innerHTML = h.map((i) => {
    const u = URL.createObjectURL(i.imagem); miniaturas.push(u);
    return `<div class="item${atual?.id === i.id ? " ativo" : ""}" data-id="${i.id}"><img src="${u}"><small>${i.motor.split(" (")[0]}</small><button class="x" data-del="${i.id}">✕</button></div>`;
  }).join("");
  $("#hist").onclick = async (e) => {
    const del = e.target.dataset.del;
    if (del) {
      e.stopPropagation();
      if (confirm("Apagar este modelo?")) {
        await apagar(del);
        if (atual?.id === del) { atual = null; mv.src = ""; $("#vazio").style.display = ""; }
        carregarHist(); status();
      }
      return;
    }
    const el = e.target.closest(".item");
    if (el) abrir(h.find((i) => i.id === el.dataset.id));
  };
}

$("#bGirar").onclick = () => { mv.autoRotate = !mv.autoRotate; $("#bGirar").classList.toggle("on", mv.autoRotate); };
$("#bLuz").onclick = () => { const on = mv.exposure > 1; mv.exposure = on ? 1 : 1.8; $("#bLuz").classList.toggle("on", !on); };
$("#bBaixar").onclick = (e) => { if (!atual) e.preventDefault(); };
mv.addEventListener("load", () => {
  texturas = mv.model.materials.map((m) => ({ t: m.pbrMetallicRoughness.baseColorTexture.texture, c: [...m.pbrMetallicRoughness.baseColorFactor] }));
});
$("#bArgila").onclick = () => {
  if (!mv.model) return;
  argila = !argila; $("#bArgila").classList.toggle("on", argila);
  mv.model.materials.forEach((m, i) => {
    const p = m.pbrMetallicRoughness;
    if (argila) { p.baseColorTexture.setTexture(null); p.setBaseColorFactor([0.75, 0.75, 0.78, 1]); }
    else { p.baseColorTexture.setTexture(texturas[i].t); p.setBaseColorFactor(texturas[i].c); }
  });
};

$("#abrirToken").onclick = () => { $("#tokenIn").value = lerToken(); $("#colabIn").value = lerColab(); $("#modal").classList.add("on"); };
$("#fecharToken").onclick = () => $("#modal").classList.remove("on");
$("#salvarToken").onclick = () => { gravar("hf_token", $("#tokenIn").value.trim()); gravar("colab_url", $("#colabIn").value.trim()); $("#modal").classList.remove("on"); status(); };

await status();
await carregarHist();
