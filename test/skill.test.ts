import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error módulo .mjs sin tipos: es el mismo algoritmo que usa `npm run huella`
import { calcularHuella } from "../scripts/huella.mjs";

const RAIZ = join(__dirname, "..");
const CARPETA = join(RAIZ, "skills", "supcoflow");
const leer = (...p: string[]) => readFileSync(join(...p), "utf8");

const skillMd = leer(CARPETA, "SKILL.md");
const textosDeLaSkill: { ruta: string; texto: string }[] = [
  { ruta: "SKILL.md", texto: skillMd },
  ...readdirSync(join(CARPETA, "referencias")).map((f) => ({
    ruta: `referencias/${f}`,
    texto: leer(CARPETA, "referencias", f),
  })),
];

type Describir = {
  version: string;
  comandos: { nombre: string; flags: string[] }[];
  flags_globales: string[];
};
// El vector es la salida de `supcoflow describe --json` de la terminal fijada. Se leen sus claves en inglés
// (`commands`, `name`, `global_flags`) y, por si la 0.11.0 publicada conserva las del 0.7.0, las castellanas:
// al re-sincronizar el vector con la terminal real, esto es lo único que puede necesitar tocarse.
function leerDescribe(archivo: string): Describir {
  const crudo = JSON.parse(leer(RAIZ, "test", "vectores", archivo));
  const comandos = (crudo.commands ?? crudo.comandos) as { name?: string; nombre?: string; flags: string[] }[];
  return {
    version: crudo.version,
    comandos: comandos.map((c) => ({ nombre: (c.name ?? c.nombre)!, flags: c.flags })),
    flags_globales: crudo.global_flags ?? crudo.flags_globales,
  };
}
const describir: Describir = leerDescribe("describe-0.12.1.json");

// ---------------------------------------------------------------------------------
// YAML mínimo: el encabezado de una skill es chico y fijo (escalares y UN nivel
// anidado). Una dependencia de YAML entera para esto sería superficie sin motivo.
// ---------------------------------------------------------------------------------
function encabezadoYaml(texto: string): Record<string, unknown> {
  const m = texto.match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) throw new Error("falta el encabezado YAML entre ---");
  const salida: Record<string, unknown> = {};
  let anidado: Record<string, string> | null = null;
  for (const linea of m[1].split("\n")) {
    if (!linea.trim()) continue;
    const sangrada = /^\s+/.test(linea);
    const kv = linea.trim().match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) throw new Error(`línea de YAML que no entiendo: ${linea}`);
    const [, clave, crudo] = kv;
    const valor = crudo.replace(/^"(.*)"$/, "$1");
    if (sangrada) {
      if (!anidado) throw new Error(`sangría sin padre: ${linea}`);
      anidado[clave] = valor;
    } else if (crudo === "") {
      anidado = {};
      salida[clave] = anidado;
    } else {
      anidado = null;
      salida[clave] = valor;
    }
  }
  return salida;
}

// ---------------------------------------------------------------------------------
// Comandos y flags contra `describe --json`.
// El vector da cada comando como UN nombre ("guide publish", "install record",
// "whoami") y cada flag como "--x: explicación" (o "--repo owner/repo: ..."), con
// los globales aparte. Por eso: de cada `supcoflow` se leen las dos palabras que le
// siguen y se prueba primero el nombre de dos palabras y después el de una (el más
// largo gana); si ninguno está en el vector, es un comando inventado.
// Sólo se miran los pedazos de código (``…`` y bloques): la prosa dice «supcoflow»
// como nombre del producto («el chat de supcoflow»), y `/supcoflow go` es la orden
// de la persona al asistente, no un comando de terminal.
// ---------------------------------------------------------------------------------
const NOMBRES = new Set(describir.comandos.map((c) => c.nombre));
// Grupos: la primera palabra de los comandos de dos palabras en el vector real
// ("guide publish", "install record", "chat on"...). Los demás son de una
// palabra ("whoami", "widget", "test"). En 0.11.0 ninguna palabra es a la vez grupo y comando (`agents` es sólo grupo).
const GRUPOS = new Set([...NOMBRES].filter((n) => n.includes(" ")).map((n) => n.split(" ")[0]));
const SOLOS = new Set([...NOMBRES].filter((n) => !n.includes(" ")));
const FLAGS_CONOCIDOS = new Set(
  [...describir.comandos.flatMap((c) => c.flags), ...describir.flags_globales].flatMap((f) => {
    const m = f.match(/^(--[a-z][a-z-]*)(?:,\s*(-[a-z]))?/);
    return m ? [m[1], ...(m[2] ? [m[2]] : [])] : [];
  }),
);
// Los flags de CADA comando (más los globales): la terminal real rechaza con `flag_no_aplica`
// (salida 3) un flag que existe pero es de otro comando, p. ej. `widget --ceiling`.
// `FLAGS_CONOCIDOS` (la unión) sólo vale para lo que no está dentro de una invocación.
const nombresDeFlags = (lista: string[]): string[] =>
  lista.flatMap((f) => {
    const m = f.match(/^(--[a-z][a-z-]*)(?:,\s*(-[a-z]))?/);
    return m ? [m[1], ...(m[2] ? [m[2]] : [])] : [];
  });
const FLAGS_GLOBALES = new Set(nombresDeFlags(describir.flags_globales));
const FLAGS_POR_COMANDO = new Map<string, Set<string>>(
  describir.comandos.map((c) => [c.nombre, new Set([...nombresDeFlags(c.flags), ...FLAGS_GLOBALES])]),
);
// Flags de otras herramientas que la skill puede nombrar. Lista cerrada: un flag
// ajeno nuevo se agrega acá a propósito; cualquier otro desconocido falla.
// --force está sólo para que la skill pueda PROHIBIRLO («Nunca `--force`»), no para usarlo.
const FLAGS_AJENOS = new Set(["--save-exact", "--porcelain", "--short", "--ignored", "--name-only", "--force", "--show-current", "--list", "--head"]);

function pedazosDeCodigo(texto: string): string[] {
  const salida: string[] = [];
  const sinBloques = texto.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, b: string) => {
    salida.push(...b.split("\n"));
    return "\n";
  });
  for (const m of sinBloques.matchAll(/`([^`\n]+)`/g)) salida.push(m[1]);
  return salida;
}

function prosa(texto: string): string {
  return texto.replace(/```[^\n]*\n[\s\S]*?```/g, "\n").replace(/`[^`\n]+`/g, " ");
}

// Un ``` sin cerrar haría que el resto del archivo se lea como código (o al revés):
// que nada escape a los revisores por estar mal cerrado.
function fencesDesbalanceadas(texto: string): boolean {
  return texto.split("\n").filter((l) => /^\s*```/.test(l)).length % 2 !== 0;
}

// Una invocación va desde `supcoflow` (o `supcoflow@X`) hasta el próximo separador de
// shell. `supcoflow` como nombre de otra cosa (@supcoflow/chat, .supcoflow/guide.md,
// supcoflow-skills, chat.supcoflow.dev) no es invocación.
// `git remote add supcoflow <url>` nombra un remoto de git que se llama así: tampoco es una invocación (1A.1, 2a).
const INVOCACION = /(?<![/\w@.-])(?<!git remote (?:add|set-url) )supcoflow(?:@[\w.]+)?(?![\w/@-]|\.\w)([^&|;]*)/g;
function invocacionesDe(pedazo: string): { tokens: string[]; desde: number; hasta: number }[] {
  return [...pedazo.matchAll(INVOCACION)].map((m) => ({
    tokens: m[1].split(/\s+/).filter(Boolean),
    desde: m.index!,
    hasta: m.index! + m[0].length,
  }));
}

// Regla del comando: se saltean los flags iniciales (`supcoflow --json widget`), y la
// primera palabra que no es flag, sea cual sea (mayúsculas, dígitos, guion bajo), tiene
// que ser un comando de una palabra o un grupo. Si es un grupo, la siguiente palabra
// que no es flag tiene que formar un comando del vector: `guide delete` falla aunque
// `guide` exista, y `guide` sin subcomando también. Un comando de una palabra no mira
// lo que le sigue (son sus argumentos).
export function comandosInventados(texto: string): string[] {
  const malos: string[] = [];
  for (const pedazo of pedazosDeCodigo(texto)) {
    for (const { tokens } of invocacionesDe(pedazo)) {
      const palabras = tokens.filter((t) => !t.startsWith("-"));
      const [a, b] = palabras;
      if (a === undefined) continue; // `supcoflow` solo, o `supcoflow --json`
      if (SOLOS.has(a)) continue;
      if (GRUPOS.has(a)) {
        if (b !== undefined && NOMBRES.has(`${a} ${b}`)) continue;
        malos.push(b === undefined ? `${a} (falta el subcomando)` : `${a} ${b}`);
        continue;
      }
      malos.push(a);
    }
  }
  return malos;
}

// El comando de una invocación (el nombre de describir: «widget», «guide check»), o null si
// no es uno (eso lo dice `comandosInventados`, no éste).
function comandoDe(tokens: string[]): string | null {
  const [a, b] = tokens.filter((t) => !t.startsWith("-"));
  if (a === undefined) return null;
  if (SOLOS.has(a)) return a;
  if (GRUPOS.has(a) && b !== undefined && NOMBRES.has(`${a} ${b}`)) return `${a} ${b}`;
  return null;
}

// Dentro de una invocación de supcoflow, el flag tiene que ser de ESE comando (o global): uno
// que existe en otro comando también falla, como en la terminal real. Si el comando no existe
// no se mira (ya lo marca `comandosInventados`) y vale la unión. Fuera de una invocación (npm,
// git, prosa) vale lo de describir o la lista cerrada de ajenos: `npx skills add x --foo` falla.
export function flagsInventados(texto: string): string[] {
  const malos: string[] = [];
  const FLAG = /(?<![\w-])(--[a-z][a-z-]*)/g;
  for (const pedazo of pedazosDeCodigo(texto)) {
    const invocaciones = invocacionesDe(pedazo);
    for (const m of pedazo.matchAll(FLAG)) {
      const inv = invocaciones.find((r) => m.index! >= r.desde && m.index! < r.hasta);
      if (!inv) {
        if (!FLAGS_CONOCIDOS.has(m[1]) && !FLAGS_AJENOS.has(m[1])) malos.push(m[1]);
        continue;
      }
      const comando = comandoDe(inv.tokens);
      const propios = comando ? FLAGS_POR_COMANDO.get(comando)! : FLAGS_CONOCIDOS;
      if (!propios.has(m[1])) malos.push(m[1]);
    }
  }
  for (const m of prosa(texto).matchAll(FLAG))
    if (!FLAGS_CONOCIDOS.has(m[1]) && !FLAGS_AJENOS.has(m[1])) malos.push(m[1]);
  return malos;
}

// Las acciones que son de la consola (la API las rechaza por clave) y lo que gasta:
// ninguna puede aparecer como algo a correr. La terminal 0.11.0 no tiene ningún comando
// de estas (el vector lo prueba abajo), así que sólo puede asomar un comando inventado
// o un script del motor (`npm run tope|invitar|aprobar|operador|clave`).
const PROHIBIDOS: RegExp[] = [
  /supcoflow(?:@[\w.]+)?\s+(cap|factory|development|access|invite|approve|operator|tope|fabrica|desarrollo|acceso|invitar|aprobar|operador)\b/, // tope, gasto, fábrica, acceso
  /supcoflow(?:@[\w.]+)?\s+(project|proyecto)\s+(delete|remove|rm|borrar|eliminar)\b/, // borrar el proyecto
  /supcoflow(?:@[\w.]+)?\s+(team|members|users|equipo|miembros|usuarios)\b/, // dar acceso a personas
  /npm run (tope|invitar|aprobar|operador|clave|clave-de-acceso)\b/,
  /--tope\b|--cap\b|--usd\b/,
];
function accionesProhibidas(texto: string): string[] {
  return pedazosDeCodigo(texto).filter((p) => PROHIBIDOS.some((r) => r.test(p)));
}

// Cada consulta a `describe` que la skill manda correr: `supcoflow describe <cmd>`, la fijada
// (`npx -y supcoflow@X describe <cmd>`) o la forma corta `describe <cmd>` (`describe` solo es el nombre, no una consulta). `objetivo` es lo que le sigue
// a `describe` sin flags ("" si es el describe entero), `version` la fijada (o null) y `antes` la frase
// de prosa que precede al pedazo, para distinguir la prohibición («Never …») de una orden.
type ConsultaDeDescribe = { objetivo: string; version: string | null; antes: string };
export function consultasDeDescribe(texto: string): ConsultaDeDescribe[] {
  const salida: ConsultaDeDescribe[] = [];
  const agregar = (pedazo: string, antes: string) => {
    const invocaciones = [...pedazo.matchAll(INVOCACION)].map((m) => ({
      tokens: m[1].split(/\s+/).filter(Boolean),
      version: m[0].match(/^supcoflow@([\w.]+)/)?.[1] ?? null,
    }));
    if (!invocaciones.length && /^describe\s/.test(pedazo.trim()))
      invocaciones.push({ tokens: pedazo.trim().split(/\s+/), version: null });
    for (const { tokens, version } of invocaciones) {
      const [primera, ...resto] = tokens.filter((t) => !t.startsWith("-"));
      if (primera === "describe") salida.push({ objetivo: resto.join(" "), version, antes });
    }
  };
  const sinBloques = texto.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, b: string) => {
    for (const linea of b.split("\n")) agregar(linea, "");
    return "\n";
  });
  for (const m of sinBloques.matchAll(/`([^`\n]+)`/g))
    agregar(m[1], sinBloques.slice(0, m.index).split(/[.!?]\s|\n\s*\n/).pop()!.replace(/\s+/g, " "));
  return salida;
}
// Una consulta está bien si nombra un comando del vector (o el comodín `<command>`), o si es el
// describe entero dentro de una prohibición. Devuelve las que no.
export function consultasDeDescribeMalas(texto: string): string[] {
  return consultasDeDescribe(texto)
    .filter(({ objetivo, antes }) =>
      objetivo === "" ? !/\bNever\b/.test(antes) : objetivo !== "<command>" && !NOMBRES.has(objetivo),
    )
    .map(({ objetivo }) => (objetivo === "" ? "describe entero" : objetivo));
}

describe("el encabezado", () => {
  const y = encabezadoYaml(skillMd);
  it("name es supcoflow y es el nombre de la carpeta", () => {
    expect(y.name).toBe("supcoflow");
    expect(basename(CARPETA)).toBe(y.name);
  });
  it("description entra en 1024 caracteres", () => {
    expect(typeof y.description).toBe("string");
    expect((y.description as string).length).toBeGreaterThan(0);
    expect((y.description as string).length).toBeLessThanOrEqual(1024);
  });
  it("metadata.version es semver", () => {
    const meta = y.metadata as Record<string, string>;
    expect(meta.version).toMatch(/^\d+\.\d+\.\d+$/);
  });
  it("el parser mínimo rechaza lo que no entiende", () => {
    expect(() => encabezadoYaml("sin encabezado")).toThrow();
  });
});

describe("los comandos y flags contra describir", () => {
  it.each(textosDeLaSkill)("$ruta: cada `supcoflow <comando>` existe", ({ texto }) => {
    expect(comandosInventados(texto)).toEqual([]);
  });
  it.each(textosDeLaSkill)("$ruta: cada --flag existe", ({ texto }) => {
    expect(flagsInventados(texto)).toEqual([]);
  });
  it.each(textosDeLaSkill)("$ruta: los ``` están balanceados", ({ texto }) => {
    expect(fencesDesbalanceadas(texto)).toBe(false);
  });
  it("control: comandos inventados", () => {
    expect(comandosInventados("run `supcoflow deploy`")).toEqual(["deploy"]);
    expect(comandosInventados("run `supcoflow install`")).toEqual(["install (falta el subcomando)"]);
    expect(comandosInventados("`supcoflow Foo`")).toEqual(["Foo"]);
    expect(comandosInventados("`supcoflow v2_x --json`")).toEqual(["v2_x"]);
    expect(comandosInventados("`supcoflow --json deploy`")).toEqual(["deploy"]);
    expect(comandosInventados("`supcoflow guide delete`")).toEqual(["guide delete"]);
    expect(comandosInventados("`supcoflow --json guide delete`")).toEqual(["guide delete"]);
    expect(comandosInventados("`supcoflow guide`")).toEqual(["guide (falta el subcomando)"]);
    expect(comandosInventados("`supcoflow widget && supcoflow nada`")).toEqual(["nada"]);
    // los nombres castellanos de la 0.7.0 son alias ocultos: no salen en `describe`, la skill no los usa
    expect(comandosInventados("`supcoflow quien-soy`")).toEqual(["quien-soy"]);
    expect(comandosInventados("`supcoflow guia publicar`")).toEqual(["guia"]);
    expect(comandosInventados("`supcoflow probar --json`")).toEqual(["probar"]);
  });
  it("control: lo válido pasa", () => {
    expect(comandosInventados("```\nnpx -y supcoflow@0.12.1 guide publish --json\n```")).toEqual([]);
    expect(comandosInventados("`supcoflow install record --skill 0.1.0`")).toEqual([]);
    expect(comandosInventados("`supcoflow --json widget`")).toEqual([]);
    expect(comandosInventados("`supcoflow whoami | cat`")).toEqual([]);
    expect(comandosInventados("the chat of supcoflow installs; ask for `/supcoflow go`")).toEqual([]);
    expect(comandosInventados("`npm i @supcoflow/chat@2.3.0` and `.supcoflow/guide.md`")).toEqual([]);
    // el remoto de git que se llama «supcoflow» no es una invocación de la terminal
    expect(comandosInventados("`git remote add supcoflow https://github.com/o/r.git`")).toEqual([]);
    expect(comandosInventados("`git remote set-url supcoflow https://github.com/o/r.git`")).toEqual([]);
    expect(comandosInventados("`git remote add supcoflow x && supcoflow deploy`")).toEqual(["deploy"]);
  });
  it("control: flags inventados", () => {
    expect(flagsInventados("`supcoflow widget --magia`")).toEqual(["--magia"]);
    expect(flagsInventados("`supcoflow widget --save-exact`")).toEqual(["--save-exact"]);
    expect(flagsInventados("`npx skills add x --foo`")).toEqual(["--foo"]);
    expect(flagsInventados("`git status --bar`")).toEqual(["--bar"]);
    expect(flagsInventados("use --inventado in prose")).toEqual(["--inventado"]);
    expect(flagsInventados("`supcoflow test --autorizo-gasto`")).toEqual(["--autorizo-gasto"]); // alias oculto de la 0.7.0
    expect(flagsInventados("`supcoflow data set --permitir nada`")).toEqual(["--permitir"]);
    // un flag real puesto en un comando que no es suyo: la terminal lo rechaza (flag_no_aplica)
    expect(flagsInventados("`supcoflow widget --ceiling 2 --json`")).toEqual(["--ceiling"]);
    expect(flagsInventados("`supcoflow guide check --authorize-spend --json`")).toEqual(["--authorize-spend"]);
    expect(flagsInventados("`supcoflow --json guide check --authorize-spend`")).toEqual(["--authorize-spend"]);
    expect(flagsInventados("`supcoflow test --allow nothing`")).toEqual(["--allow"]);
    expect(flagsInventados("`supcoflow whoami && supcoflow widget --expect-policy save`")).toEqual(["--expect-policy"]);
    expect(flagsInventados("`supcoflow widget --json`")).toEqual([]);
    expect(flagsInventados("`supcoflow guide check --json`")).toEqual([]);
    expect(flagsInventados("`supcoflow data set --allow nothing`")).toEqual([]);
    expect(flagsInventados("`npm i @supcoflow/chat@2.3.0 --save-exact`")).toEqual([]);
    expect(flagsInventados("`supcoflow test --authorize-spend --ceiling 2.00 --expect-policy save`")).toEqual([]);
    expect(flagsInventados("`git status --porcelain`")).toEqual([]);
  });
  it("control: un ``` sin cerrar se detecta", () => {
    expect(fencesDesbalanceadas("```\nsupcoflow widget\n")).toBe(true);
    expect(fencesDesbalanceadas("```\nx\n```\n")).toBe(false);
  });
});

describe("la versión de la terminal", () => {
  const fijadas = skillMd.match(/supcoflow@[^\s`'")]+/g) ?? [];
  it("SKILL.md fija la terminal y es la del vector", () => {
    expect(fijadas.length).toBeGreaterThan(0);
    for (const f of fijadas) expect(f).toBe(`supcoflow@${describir.version}`);
  });
  it("ningún archivo usa @latest ni una versión distinta", () => {
    for (const { texto } of textosDeLaSkill) {
      expect(texto).not.toMatch(/supcoflow@latest/);
      for (const f of texto.match(/(?<![/\w-])supcoflow@[^\s`'")]+/g) ?? [])
        expect(f).toBe(`supcoflow@${describir.version}`);
    }
  });
});

describe("el vector de describe es el de la terminal 0.12.1 (T9, cuenta de IA)", () => {
  const crudo = leer(RAIZ, "test", "vectores", "describe-0.12.1.json");
  const nombresDeArchivo = readdirSync(join(RAIZ, "test", "vectores"));
  it("hay un único vector de describe y es el de la 0.12.1", () => {
    expect(nombresDeArchivo.filter((f) => f.startsWith("describe-"))).toEqual(["describe-0.12.1.json"]);
    expect(JSON.parse(crudo).version).toBe("0.12.1");
  });
  it("lo que la skill nombra de la 0.8.1 sigue en lo que la terminal dice: maquina, intento_pendiente, contexto_incoherente y el remoto supcoflow", () => {
    for (const nombre of ["maquina", "intento_pendiente", "contexto_incoherente", "proyecto_del_clon_distinto", "archivo_del_clon_ilegible", "dueno_distinto_del_login", "sin_github", "git remote add supcoflow"])
      expect(crudo, nombre).toContain(nombre);
    for (const nombre of ["maquina", "intento_pendiente", "contexto_incoherente", "sin_repo"])
      expect(textosDeLaSkill.some(({ texto }) => texto.includes(nombre)), `la skill no nombra ${nombre}`).toBe(true);
  });
  it("el vector no es el de la 0.8.0: `project show` trae `contexto` y `test` trae `maquina`", () => {
    const d = JSON.parse(crudo) as { comandos: { nombre: string; resumen: string }[] };
    expect(d.comandos.find((c) => c.nombre === "project show")!.resumen).toContain("`contexto`");
    expect(d.comandos.find((c) => c.nombre === "test")!.resumen).toContain("`maquina`");
  });
  it("lo que la skill 0.4 usa de la 0.9.0 sigue en lo que la terminal dice: interfaz_propia, --shape own-interface, --file repetible, el total de la instalación y aviso", () => {
    const d = JSON.parse(crudo) as { comandos: { nombre: string; flags: string[] }[] };
    expect(d.comandos.find((c) => c.nombre === "widget")!.flags.join("\n")).toContain("interfaz_propia");
    const registro = d.comandos.find((c) => c.nombre === "install record")!.flags.join("\n");
    expect(registro).toMatch(/--shape widget\|own-interface/);
    expect(registro).toMatch(/--file path:[^\n]*can be repeated/);
    expect(d.comandos.find((c) => c.nombre === "diagnose")!.flags.join("\n")).toContain("total: 7");
    for (const nombre of ["interfaz_propia", "own-interface", "aviso", "archivos", "forma", "contrato"])
      expect(crudo, nombre).toContain(nombre);
  });
  it("lo que la skill 0.5 usa de la 0.11.0 está en lo que la terminal dice: agents show/check/configure/set-key, ia_del_chat, ia_del_triaje, 7 u 8", () => {
    const d = JSON.parse(crudo) as { comandos: { nombre: string; resumen: string; flags: string[] }[] };
    const c = (n: string) => d.comandos.find((x) => x.nombre === n)!;
    for (const n of ["agents show", "agents set-key", "agents check", "agents configure"]) expect(c(n), n).toBeDefined();
    expect(c("agents show").flags.join("\n")).toMatch(/--agent chat\|triage: only that agent/);
    expect(c("agents show").flags.join("\n")).toContain("agentes: [{ agente, estado, cuenta_lista, cuenta:");
    expect(c("agents show").resumen).toMatch(/`lista` ready, `rechazada` rejected by the provider, `sin_saldo` out of balance, `falta` missing/);
    expect(c("agents show").resumen).toMatch(/`cuenta_lista` says only that the ACCOUNT is ready, not that the agent's configuration is approved/);
    expect(c("agents show").resumen).toMatch(/does NOT ask for the key in the chat/);
    expect(c("agents set-key").resumen).toMatch(/sin_terminal/);
    expect(c("agents set-key").resumen).toMatch(/requiere_dueno/);
    expect(c("agents check").resumen).toMatch(/cuenta_rechazada \/ cuenta_sin_saldo/);
    expect(c("agents configure").flags.join("\n")).toMatch(/--option agile\|standard\|plus/);
    expect(c("agents configure").flags.join("\n")).toMatch(/--data-retention allow\|deny/);
    expect(c("agents configure").resumen).toMatch(/no_desde_la_terminal/);
    expect(c("agents configure").resumen).toMatch(/message caps \(per project and per user\) are also set only in the Agents tab/);
    expect(c("diagnose").flags.join("\n")).toContain("total: 7 | 8");
    expect(c("diagnose").resumen).toContain("`ia_del_chat`");
    expect(c("diagnose").resumen).toContain("`ia_del_triaje`");
    expect(c("diagnose").resumen).toMatch(/once AI accounts are required/);
  });
});

describe("la guía de ejemplo", () => {
  const ejemplo = leer(RAIZ, "test", "vectores", "guia-de-ejemplo.md");
  // Calculado una vez y comparado a mano con src/guia/vectores/guia-de-ejemplo.md del
  // motor (T2.3): si el motor cambia su ejemplo, este número y la copia se rehacen juntos.
  // El vector es copia de `src/guia/vectores/guia-de-ejemplo.md` de fm/e1-motor (plan 1A, T4.1); V-K lo compara antes de publicar.
  const HUELLA_DE_LA_GUIA_DE_EJEMPLO =
    "5a3e96c98f5a7fe05791084bf56520f17cfcc696f135045584515024f9e897ad";
  it("el vector es el mismo que el del motor", () => {
    expect(createHash("sha256").update(readFileSync(join(RAIZ, "test/vectores/guia-de-ejemplo.md"))).digest("hex")).toBe(
      HUELLA_DE_LA_GUIA_DE_EJEMPLO,
    );
  });
  it("referencias/guia.md lo incluye literal", () => {
    expect(leer(CARPETA, "referencias", "guia.md")).toContain(ejemplo.trimEnd());
  });
});

describe("la versión clavada al texto", () => {
  const registro = JSON.parse(leer(RAIZ, "test", "vectores", "huella-de-la-skill.json")) as {
    version: string;
    huella: string;
  };
  const version = (encabezadoYaml(skillMd).metadata as Record<string, string>).version;
  it("la huella del texto es la registrada para su versión", () => {
    const huella = calcularHuella();
    if (version === registro.version) {
      expect(
        huella,
        "el texto cambió y metadata.version sigue igual: subí la versión y corré `npm run huella -- --escribir`",
      ).toBe(registro.huella);
    } else {
      expect.fail(
        `metadata.version (${version}) no es la registrada (${registro.version}): corré \`npm run huella -- --escribir\``,
      );
    }
  });
});

describe("--sin-subir-version", () => {
  // Sobre una copia (HUELLA_RAIZ): la huella de una versión publicada no se reescribe.
  function correr(versionRegistrada: string) {
    const raiz = mkdtempSync(join(tmpdir(), "huella-"));
    cpSync(join(RAIZ, "skills"), join(raiz, "skills"), { recursive: true });
    cpSync(join(RAIZ, "test"), join(raiz, "test"), { recursive: true });
    const archivo = join(raiz, "test", "vectores", "huella-de-la-skill.json");
    const registro = JSON.stringify({ version: versionRegistrada, huella: "0".repeat(64) });
    writeFileSync(archivo, registro);
    const r = spawnSync("node", [join(RAIZ, "scripts", "huella.mjs"), "--escribir", "--sin-subir-version"], {
      env: { ...process.env, HUELLA_RAIZ: raiz },
      encoding: "utf8",
    });
    return { r, despues: readFileSync(archivo, "utf8"), registro };
  }
  it("se niega si la versión registrada no es la sin publicar (0.5.0)", () => {
    const { r, despues, registro } = correr("1.0.0");
    expect(r.status).toBe(1);
    expect(despues).toBe(registro);
  });
  it("con la 0.5.0 (sin publicar) reescribe", () => {
    const { r, despues, registro } = correr("0.5.0");
    expect(r.status).toBe(0);
    expect(despues).not.toBe(registro);
  });
});

// El único comando que gasta, tal cual: el techo y la política son los que la persona vio (R5), nunca releídos.
const COMANDO_QUE_GASTA = "`supcoflow test --authorize-spend --ceiling <ceiling> --expect-policy <policy> --json`";

describe("lo que la skill no hace", () => {
  it.each(textosDeLaSkill)("$ruta: ninguna acción de consola ni de gasto aparece como algo a correr", ({ texto }) => {
    expect(accionesProhibidas(texto)).toEqual([]);
  });
  it("control: el revisor las atrapa", () => {
    for (const mala of [
      "`supcoflow tope --usd 50`",
      "`npx -y supcoflow@0.12.1 project delete`",
      "`npx -y supcoflow@0.12.1 proyecto borrar`",
      "`supcoflow factory on`",
      "`supcoflow fabrica encender`",
      "`supcoflow access give`",
      "`supcoflow acceso dar`",
      "`npm run invitar -- --login x`",
    ])
      expect(accionesProhibidas(mala), mala).not.toEqual([]);
  });
  it("la terminal 0.11.0 no tiene comandos de esas acciones", () => {
    for (const nombre of NOMBRES) expect(nombre).not.toMatch(/\bcap\b|delete|factory|access|invite|tope|borrar|fabrica|acceso|invitar/);
  });
  it("--authorize-spend sólo se nombra en el nivel 3 y en las reglas, y el nivel 3 pregunta antes", () => {
    for (const { ruta, texto } of textosDeLaSkill)
      if (texto.includes("--authorize-spend"))
        expect(["SKILL.md", "referencias/prueba.md"], ruta).toContain(ruta);
    const prueba = leer(CARPETA, "referencias", "prueba.md");
    const iPregunta = prueba.indexOf("**Ask the person**");
    const iComando = prueba.indexOf(COMANDO_QUE_GASTA);
    expect(iPregunta).toBeGreaterThan(0);
    expect(iComando).toBeGreaterThan(iPregunta);
    expect(prueba).toMatch(/never add `--authorize-spend` on your own/);
    expect(skillMd).toMatch(/never add\s+`--authorize-spend` without that yes/);
  });
  it("el nivel 3 nunca relanza un arranque_incierto desde la terminal y cuenta el cobro pendiente como tal", () => {
    const prueba = leer(CARPETA, "referencias", "prueba.md");
    expect(prueba).toMatch(/An `arranque_incierto` is not relaunched from the terminal/);
    expect(prueba).toMatch(/Never count it as 0/);
    expect(prueba).toMatch(/`pendiente` or `perdido`/);
  });
  it("ninguna clave scf_ escrita en los textos", () => {
    for (const { texto } of textosDeLaSkill) expect(texto).not.toMatch(/scf_[A-Za-z0-9]{8,}/);
  });
});

// ---------------------------------------------------------------------------------
// 0.3.0: inglés, la escena de la landing, las reglas del negocio con el diff, un solo chat.
// ---------------------------------------------------------------------------------
// Los textos se reparten en renglones al escribirlos: las frases se buscan con los espacios normalizados.
const P = (t: string) => t.replace(/\s+/g, " ");
// La promesa de 1B pide que el chat NO ofrezca capturas / señalar si el acuerdo las rechaza.
// En 1A el botón sigue apareciendo; ninguna instrucción puede mandar a «comprobar» lo contrario.
const PROMESA_DE_1B_EN_EL_BOTON: RegExp[] = [
  /\b(?:chat|widget)\b[^.]{0,40}\b(?:must|should|shall|will)? ?not (?:offer|show|display|attach)\b/i,
  /\b(?:does not|doesn't|do not|don't) (?:offer|show|display)\b[^.]{0,60}\b(?:screenshot|attach|pointing|point at)/i,
];
const seccion = (texto: string, desde: RegExp, hasta?: RegExp): string => {
  const i = texto.search(desde);
  expect(i, `no encuentro ${desde}`).toBeGreaterThanOrEqual(0);
  const resto = texto.slice(i + 1);
  const j = hasta ? resto.search(hasta) : -1;
  return j < 0 ? texto.slice(i) : texto.slice(i, i + 1 + j);
};
const enOrden = (crudo: string, piezas: string[]) => {
  const texto = P(crudo);
  let desde = -1;
  for (const p of piezas) {
    const i = texto.indexOf(p, desde + 1);
    expect(i, `falta, o está fuera de orden: ${p}`).toBeGreaterThan(desde);
    desde = i;
  }
};

describe("el texto está en inglés", () => {
  // Alarma parcial, no prueba: atrapa un renglón castellano olvidado, no una frase mal traducida (eso se lee).
  it.each(textosDeLaSkill)("$ruta: ningún carácter castellano (¿ ¡ ñ tildes)", ({ texto }) => {
    expect(texto.match(/[¿¡ñáéíóú]/g) ?? []).toEqual([]);
  });
  it("conserva «hablale a la persona en su idioma» (la charla del asistente no es el producto)", () => {
    expect(P(skillMd)).toMatch(/Talk to the person in the language they use/);
  });
  it("la skill es la 0.8.3 y fija la terminal 0.12.1", () => {
    expect((encabezadoYaml(skillMd).metadata as Record<string, string>).version).toBe("0.8.3");
    expect(describir.version).toBe("0.12.1");
    expect(consultasDeDescribe(skillMd)).toContainEqual(expect.objectContaining({ objetivo: "whoami", version: describir.version }));
    expect(P(skillMd)).toContain('if it says `"version":"0.12.1"`');
  });
  it.each(textosDeLaSkill)(
    "$ruta: cada `describe` que manda correr nombra un comando del vector, nunca el describe entero (unos 500 a 1.000 tokens, no 50 KB)",
    ({ texto }) => {
      expect(consultasDeDescribeMalas(texto)).toEqual([]);
    },
  );
  it("la skill consulta `describe` comando por comando", () => {
    const objetivos = textosDeLaSkill.flatMap(({ texto }) => consultasDeDescribe(texto).map((c) => c.objetivo));
    expect(objetivos.filter((o) => o !== "").length).toBeGreaterThan(0);
  });
  it("control: consultas a describe", () => {
    expect(consultasDeDescribeMalas("First run `supcoflow describe --json`.")).toEqual(["describe entero"]);
    expect(consultasDeDescribeMalas("Run `npx -y supcoflow@0.12.1 describe --json` once.")).toEqual(["describe entero"]);
    expect(consultasDeDescribeMalas("```\nsupcoflow describe --json\n```")).toEqual(["describe entero"]);
    expect(consultasDeDescribeMalas("Read `describe --json` first.")).toEqual(["describe entero"]);
    expect(consultasDeDescribeMalas("Never read it. Then read `describe --json`.")).toEqual(["describe entero"]);
    expect(consultasDeDescribeMalas("`supcoflow describe deploy --json`")).toEqual(["deploy"]);
    expect(consultasDeDescribeMalas("`describe guide delete`")).toEqual(["guide delete"]);
    expect(consultasDeDescribeMalas("`supcoflow describe whoami --json`")).toEqual([]);
    expect(consultasDeDescribeMalas("`npx -y supcoflow@0.12.1 describe repo connect --json`")).toEqual([]);
    expect(consultasDeDescribeMalas("`supcoflow describe <command> --json`")).toEqual([]);
    expect(consultasDeDescribeMalas("Never read the whole\n  `describe --json` (about 50 KB).")).toEqual([]);
    expect(consultasDeDescribeMalas("`supcoflow whoami --json` and `.supcoflow/describe`")).toEqual([]);
    expect(consultasDeDescribeMalas("an old 0.7.0 has no `describe`")).toEqual([]);
  });
  it("el vector de describe no trae ni un nombre de comando ni de flag castellano", () => {
    const crudo = leer(RAIZ, "test", "vectores", "describe-0.12.1.json");
    for (const castellano of ["quien-soy", "describir", "guia publicar", "instalacion anotar", "--autorizo-gasto", "--permitir", "--modo"])
      expect(crudo, castellano).not.toContain(castellano);
  });
});

describe("la tabla de errores de la guía sale de los motivos del motor", () => {
  type Motivo = { motivo: string; queHacer: string };
  const motivos: Motivo[] = JSON.parse(leer(RAIZ, "test", "vectores", "motivos-de-la-guia.json"));
  const guia = leer(CARPETA, "referencias", "guia.md");
  // `motivos-del-motor.json` es copia byte a byte de `src/guia/vectores/motivos.json` del motor (plan 1A, T4.1);
  // `motivos-de-la-guia.json` le suma `queHacer`, que es propio de la skill. El conjunto tiene que ser EXACTAMENTE el del motor.
  const delMotor: string[] = JSON.parse(leer(RAIZ, "test", "vectores", "motivos-del-motor.json"));
  it("hay motivos", () => expect(motivos.length).toBeGreaterThan(10));
  it("el conjunto de motivos de la skill es exactamente el del motor, sin repetidos", () => {
    expect(new Set(delMotor).size).toBe(delMotor.length);
    expect(motivos.map((m) => m.motivo).sort()).toEqual([...delMotor].sort());
  });
  it("cada motivo del motor tiene una fila en la tabla de errores de referencias/guia.md", () => {
    const filas = guia.split("\n").filter((l) => l.startsWith("| `"));
    for (const m of delMotor) expect(filas.filter((f) => f.startsWith(`| \`${m}\` |`)), m).toHaveLength(1);
  });
  it.each(motivos)("$motivo", ({ motivo, queHacer }) => {
    expect(P(guia)).toContain(`\`${motivo}\``);
    expect(P(guia)).toContain(queHacer);
  });
  it("usa la ruta nueva y las etiquetas nuevas, y nombra la caída a la vieja", () => {
    expect(P(guia)).toContain(".supcoflow/guide.md");
    for (const etiqueta of ["What it's for:", "What users can do:", "Common problems:", "Where:"]) expect(P(guia)).toContain(etiqueta);
    expect(P(guia)).toMatch(/\.supcoflow\/guia\.md` is the old name/);
  });
});

describe("la escena de la landing (spec §10)", () => {
  it("al conectar el repo dice las dos frases de la landing", () => {
    expect(P(skillMd)).toContain("The Supcoflow GitHub App isn't on <owner/repo> yet. Approve it in the browser.");
    expect(P(skillMd)).toContain("Connected. Created the project <slug>.");
  });
  it("una sola confirmación con los valores por defecto (D2), y las dos preguntas de cambio, cada una aparte y con el texto exacto y en orden", () => {
    enOrden(skillMd, [
      "Use these settings? The chat sees the page and browser, reports are saved for you to review, and nothing is spent.",
      "1. Yes, use them (recommended)",
      "2. Let me change something",
      "What can the chat see about your users?",
      "1. Who they are, the page, and screenshots",
      "2. Only the page and browser",
      "3. Only what they type",
      "What happens when someone reports a problem?",
      "1. Look into it right away",
      "2. Save it for me to review",
    ]);
    const p5 = P(seccion(skillMd, /^## 5\./m, /^## 6\./m));
    expect(p5).toMatch(/ONE confirmation with the recommended settings, not three\s+questions/);
    expect(p5).toMatch(/the chat sees the page and the browser, and nothing about who they are\s+or what they have on screen; a report is saved for the person to review, not investigated; no paid test/);
    expect(p5).toMatch(/With 1: `supcoflow data set --allow page_and_browser`, `supcoflow policy set --mode save`/);
    expect(p5).toMatch(/it does not spend, and that they can change any of it\s+later/);
  });
  it("la instalación no pregunta ni corre la prueba paga: sin tercera pregunta, sin `--authorize-spend`, sin `test --full --json` en el orden", () => {
    const p5 = P(seccion(skillMd, /^## 5\./m, /^## 6\./m));
    expect(p5).not.toContain("Run one real test now?");
    expect(p5).toMatch(/\*\*The test is not asked here\.\*\* The install never offers a paid test/);
    const orden = P(seccion(skillMd, /^The full order:/m, /^Testing beyond that/m));
    expect(orden).not.toContain("--authorize-spend");
    expect(orden).not.toMatch(/`supcoflow test --(full )?json`/);
    expect(orden).toMatch(/\*\*No test in the install\.\*\* Do not run `supcoflow test` here and do not offer a paid test: the install spends nothing/);
  });
  it("cada respuesta de la primera pregunta va a un `data set --allow`", () => {
    const p5 = seccion(skillMd, /^## 5\./m, /^## 6\./m);
    expect(P(p5)).toMatch(/`supcoflow data set --allow user_id,user_role[^`]*page_and_browser[^`]*screenshots[^`]*elements[^`]*`/);
    expect(P(p5)).toMatch(/`supcoflow data set --allow page_and_browser`/);
    expect(P(p5)).toMatch(/`supcoflow data set --allow nothing`/);
  });
  it("paso 3: un acuerdo sin fijar es `acuerdo_fijado: false` (motor actual) o `acuerdo: null` (motor viejo), y entra en la confirmación del punto 5", () => {
    const orden = P(seccion(skillMd, /^The full order:/m, /^Testing beyond that/m));
    const paso3 = orden.match(/3\. `supcoflow config --json`[^]*?(?= 4\. `supcoflow agents show)/)?.[0] ?? "";
    expect(paso3).toMatch(/`acuerdo_fijado: false` or `acuerdo: null`/);
    expect(paso3).toMatch(/data agreement is not set/);
    expect(paso3).toMatch(/`politica\.fijada_en: null`\s+means the policy is not set/);
    expect(paso3).toMatch(/goes in the confirmation\s+of point 5/);
  });
  it("la pregunta de datos conserva la salvedad de hoy (1A): el acuerdo no frena lo que ve la IA del chat", () => {
    const p5 = seccion(skillMd, /^## 5\./m, /^## 6\./m);
    expect(P(p5)).toMatch(/limits what is SAVED in Supcoflow and what the investigating AI reads, not what the chat's AI sees while it talks/);
    expect(P(p5)).toMatch(/this chat always offers users screenshots and pointing at elements/);
    expect(P(p5)).toMatch(/if the agreement rejects them, they are discarded when saved/);
  });
  it("ninguna frase de la promesa de 1B (skill 0.3.2, tras 1A.1) en el texto", () => {
    for (const { ruta, texto } of textosDeLaSkill) {
      expect(P(texto), ruta).not.toMatch(/does not see it either/);
      expect(P(texto), ruta).not.toMatch(/does not offer screenshots or pointing at elements/);
      expect(P(texto), ruta).not.toMatch(/unless they are allowed/);
      expect(PROMESA_DE_1B_EN_EL_BOTON.some((r) => r.test(P(texto))), ruta).toBe(false);
    }
  });
  it("control: el detector de la promesa de 1B en el botón ve las formulaciones de «el chat no debe ofrecer»", () => {
    const detecta = (t: string) => PROMESA_DE_1B_EN_EL_BOTON.some((r) => r.test(t));
    expect(detecta("If they did not allow them, the chat must not offer to attach one: check that.")).toBe(true);
    expect(detecta("the chat should not offer screenshots")).toBe(true);
    expect(detecta("check that the chat does not show the screenshot button")).toBe(true);
    expect(detecta("the chat must not show the pointing tool")).toBe(true);
    expect(detecta("The chat's screenshot button can still show up, and that is not a failure of this stage.")).toBe(false);
    expect(detecta("the chat always offers users screenshots and pointing at elements")).toBe(false);
  });
  it("la prueba de nivel 2 (captura) conserva la salvedad de 1A: sin permiso no se adjunta, el botón puede seguir", () => {
    const prueba = leer(CARPETA, "referencias", "prueba.md");
    const n2 = seccion(prueba, /^## Level 2\b/m, /^## Level 3\b/m);
    expect(P(n2)).toMatch(/If they did not allow them, attach none to test/);
    expect(P(n2)).toMatch(/screenshot button can still show up, and that is not a failure of this stage/);
    expect(P(n2)).toMatch(/the agreement acts when the report is SAVED and on the AI that investigates, not on what the chat's AI sees while it talks/);
    expect(P(n2)).toMatch(/Do not report it as a privacy failure and do not change the widget to hide it/);
  });
  it("las reglas del negocio no van en la confirmación, y «Save it» dice que la prueba, cuando se pide aparte, no gasta", () => {
    const p5 = seccion(skillMd, /^## 5\./m, /^## 6\./m);
    expect(P(p5)).toMatch(/With "Save it for me to review"\s+that test spends nothing/);
    expect(P(p5)).not.toMatch(/Anything about your business/);
  });
  it("sin saldo ni tope en ningún texto", () => {
    expect(P(skillMd)).not.toMatch(/monthly cap|US\$ <balance>|saldo_usd|tope_usd|the ceiling and the balance/);
  });
  it("«From your code: …, on N pages» con N contado de los page.tsx bajo el layout elegido", () => {
    expect(P(skillMd)).toContain("From your code: ");
    expect(P(skillMd)).toMatch(/on N pages/);
    expect(P(skillMd)).toMatch(/count the `page\.tsx` files under the layout/);
  });
  it("el sí de la prueba (nivel 3, aparte de la instalación) autoriza UNA prueba con ESE techo y ESA política", () => {
    const prueba = P(leer(CARPETA, "referencias", "prueba.md"));
    expect(prueba).toContain(COMANDO_QUE_GASTA);
    expect(prueba).toMatch(/exactly the number you showed and `<policy>` is `investigate` or `save` as you offered it/);
    expect(prueba).toMatch(/Never a number or a policy you re-read/);
    expect(prueba).toMatch(/`techo_distinto` or `politica_distinta` \(4\)/);
    expect(prueba).toMatch(/the install never asks it/);
  });
  it("`--authorize-spend` va siempre con `--ceiling` y `--expect-policy`", () => {
    for (const { ruta, texto } of textosDeLaSkill)
      for (const pedazo of pedazosDeCodigo(texto).filter((p) => /\bsupcoflow\b.*\btest\b.*--authorize-spend/.test(p))) {
        expect(pedazo, ruta).toMatch(/--ceiling/);
        expect(pedazo, ruta).toMatch(/--expect-policy/);
      }
  });
  it("al final: `diagnose`, nada se prueba ni se gasta, y después el resumen", () => {
    const final = seccion(skillMd, /^## 3\./m, /^## 4\./m);
    enOrden(final, [
      "Checked sign-in, repo, GitHub App, allowed sites, chat, guide and interface: N of 7, at no cost.",
      "Nothing is",
      "tested or spent here",
    ]);
  });
  it("el resumen: «Done. The chat is a bubble on N pages, in English.» (widget) con la frase de la política, en tres líneas", () => {
    const resumen = seccion(skillMd, /^## 13\./m);
    expect(P(resumen)).toContain("Done. The chat is a bubble on N pages, in English.");
    expect(P(resumen)).toContain("Each problem gets looked into and ends up as an issue.");
    expect(P(resumen)).toContain("Each problem is saved for you to review.");
    expect(P(resumen)).toMatch(/three lines at most/);
    expect(P(resumen)).toMatch(/the pull request is open \("merging it is up to you", with its URL\), or the branch is committed\s+but not pushed \("pushing `<branch>` and opening the pull request is up to you"\)/);
    expect(P(resumen)).toMatch(/and that a test can be run later \(it is not run here\)/);
  });
});

describe("la guía: reglas del negocio, rama nueva, PR y publicación (spec §10.1, decisión 4; D1 y D4 del informe de instalación)", () => {
  const p9 = () => seccion(skillMd, /^## 9\./m, /^## 10\./m);
  const PREGUNTA = "Anything about your business the chat must know — deadlines, refunds, prices? I won't guess them from the code.";
  it("la pregunta de reglas del negocio va con el diff y el mensaje de commit mostrados antes, y es una pregunta aparte con la herramienta de opciones", () => {
    const paso1 = seccion(p9(), /^1\./m, /^2\./m);
    expect(P(paso1)).toContain(PREGUNTA);
    expect(P(paso1)).toMatch(/git diff -- <files>/);
    expect(P(paso1)).toMatch(/the exact commit message/);
    expect(P(paso1)).toMatch(/ask, one\s+question at a time with the options tool/);
    expect(P(paso1)).toMatch(/Options: "Nothing to add" and "Yes, I'll tell you"/);
  });
  it("la pregunta aparece ANTES del commit", () => {
    const nueve = P(p9());
    expect(nueve.indexOf(PREGUNTA)).toBeGreaterThan(0);
    expect(nueve.indexOf(PREGUNTA)).toBeLessThan(nueve.indexOf("git commit -m"));
  });
  it("si contesta con reglas: se agregan a la guía, `guide check` otra vez y el diff de nuevo antes del commit", () => {
    expect(P(p9())).toMatch(/If they give rules,\s+add them to the guide, run `supcoflow guide check --json` again and show the diff again before the commit/);
  });
  it("«nunca las deduzcas del código» se conserva y la pregunta no es parte de la confirmación", () => {
    expect(P(skillMd)).toMatch(/Never deduce them from the code/);
    const p5 = seccion(skillMd, /^## 5\./m, /^## 6\./m);
    expect(P(p5)).not.toContain(PREGUNTA);
  });
  it("D4: nunca commitea ni sube la rama principal, nunca mergea, nunca fuerza; la guía va a una rama NUEVA y el PR lo mergea la persona", () => {
    expect(P(p9())).toMatch(/Never push or commit on the project's main branch \(`proyecto\.rama`\), never merge, never `--force`\. The guide goes on a\s+NEW branch of its own/);
    expect(P(p9())).toMatch(/`git switch -c <new>`/);
    expect(P(p9())).toMatch(/Never merge it: merging is the person's/);
    expect(P(skillMd)).toMatch(/Push `<rama>` or commit on it, merge a pull request, or force anything/);
  });
  it("D4: el push y el PR, con su propia pregunta y un sí; `gh` si está, y si no el enlace de comparar abierto en el navegador", () => {
    const paso3 = P(seccion(p9(), /^3\./m, /^4\./m));
    expect(paso3).toMatch(/only after the commit and with its own question: "Push `<new>` and open the pull request into\s+`<rama>`\?"/);
    expect(paso3).toMatch(/`git push -u origin <new>` \(only that branch, never `<rama>`\)/);
    expect(paso3).toMatch(/`gh pr create --base <rama> --head <new>`/);
    expect(paso3).toMatch(/https:\/\/github\.com\/<owner>\/<repo>\/compare\/<rama>\.\.\.<new>\?expand=1/);
    expect(paso3).toMatch(/opened in the browser \(`open` on macOS,\s+`xdg-open` on Linux\)/);
    expect(paso3).toMatch(/Give the pull request's URL/);
    expect(P(skillMd)).not.toMatch(/git push (?:origin )?(?:main|master)\b/);
  });
  it("D1: la primera guía puede salir de la terminal mientras el proyecto no tenga ninguna publicada desde GitHub; después, sólo `--from-github` en la rama principal", () => {
    const paso4 = P(seccion(p9(), /^4\./m, /^5\./m));
    expect(paso4).toMatch(/\*\*The project has no guide published from GitHub yet\*\* \(no publication is verified in GitHub\): the first guide may go\s+from the terminal/);
    expect(paso4).toMatch(/`supcoflow guide publish --json` \(the engine decides and says if it refuses/);
    expect(paso4).toMatch(/\*\*The project already has a guide published from GitHub\*\*: only `supcoflow guide publish --from-github --json`, and\s+only when `git branch --show-current` is `<rama>`/);
    expect(paso4).toMatch(/Never\s+`supcoflow guide publish --json` without `--from-github`, on any branch, not even with a yes/);
    expect(paso4).toMatch(/exits 5 `guia_no_subida` or `guia_distinta`, GitHub's `<rama>` does not have this guide yet/);
    const p7 = P(seccion(skillMd, /^7\. `git status/m, /^8\. /m));
    expect(p7).toMatch(/publication of\s+step 4/);
  });
  it("después de publicar mira `guide versions --json` si hay una guía vigente; sin ninguna, frena antes de `chat on`", () => {
    const paso4 = P(seccion(p9(), /^4\./m, /^5\./m));
    expect(paso4).toMatch(/First `supcoflow guide versions --json` \(it only reads\)/);
    expect(paso4).toMatch(/If there is no\s+guide that governs \(`vigente` null\) and this one did not go live, the chat has no guide: stop before `chat on`/);
    expect(paso4).toMatch(/also when it was already live from a cut session: say so and go on/);
  });
  it("sin publicar dice dónde está la guía (PR abierto, rama sin subir o sin commit), y desde otra rama no publica con `--from-github`", () => {
    const paso5 = P(seccion(p9(), /^5\./m, /^## 10\./m));
    expect(paso5).toMatch(/"The pull\s+request is open: merging it is up to you"/);
    expect(paso5).toMatch(/"The branch `<new>` is committed here; pushing it and opening the pull\s+request is up to you"/);
    expect(paso5).toMatch(/"The guide is in no commit yet"/);
    expect(P(p9())).toMatch(/On any other branch, or with no branch,\s+do not run it/);
    expect(P(skillMd)).toMatch(/If the project has no live guide and step 4 did not publish, stop here: skip steps 8 and 9 and end with\s+"Not finished"/);
  });
  it("con la carpeta `.supcoflow/knowledge/`, el diff y el commit de §9 son los de sus documentos, no `guide.md`", () => {
    expect(P(p9())).toMatch(/The guide's files are the documents of `\.supcoflow\/knowledge\/` you wrote \(point 8\), or, in a repo that only has the\s+single file, that file \(`\.supcoflow\/guide\.md` or `guia\.md`\)/);
    expect(P(p9())).toContain("`git add -- <files>`");
    expect(P(p9())).toContain('`git commit -m "<message>" -- <files>`');
    expect(P(p9())).not.toContain("-- .supcoflow/guide.md");
  });
});

// ---------------------------------------------------------------------------------
// D4 (rama nueva, nunca la principal): la skill lee dónde está parada y crea una rama propia.
// ---------------------------------------------------------------------------------
describe("la rama del commit de la guía (1A.1, fricción 4; D4: rama nueva)", () => {
  const p9 = () => P(seccion(skillMd, /^## 9\./m, /^## 10\./m));
  const paso1 = () => P(seccion(seccion(skillMd, /^## 9\./m, /^## 10\./m), /^1\./m, /^2\./m));
  it("antes de preguntar lee la rama con `git branch --show-current` y la compara con la `rama` del proyecto", () => {
    expect(paso1()).toContain("`git branch --show-current`");
    expect(paso1()).toMatch(/`rama`/);
    expect(paso1()).toMatch(/`supcoflow project show --json`/);
    expect(paso1().indexOf("`git branch --show-current`")).toBeLessThan(paso1().indexOf("ask, one"));
  });
  it("en la rama principal: commitea en una rama nueva, nunca en ella, y la pregunta la nombra", () => {
    expect(paso1()).toMatch(/On `<rama>`: "I'll commit it on a new branch, `<new>`, not on `<rama>`\."/);
    expect(paso1()).toMatch(/`supcoflow\/guide`, or `supcoflow\/guide-<n>` if it exists/);
  });
  it("en otra rama: lo dice y avisa que el PR llevaría los commits de esa rama; commit en rama nueva desde ahí, o no ahora", () => {
    expect(paso1()).toMatch(/On another branch: say "You're on `<branch>`, not on `<rama>`; a pull request from a new branch made here would\s+carry this branch's commits too\."/);
    expect(paso1()).toMatch(/Options: commit on a new branch from here, or not now/);
  });
  it("sin rama (HEAD suelto o salida vacía): recomienda no commitear, y si igual quiere, la rama nueva parte de ese commit", () => {
    expect(paso1()).toMatch(/No branch \(detached HEAD, empty output\): recommend not committing; if they still want it, the new branch starts\s+from this commit/);
  });
  it("si no se puede leer la rama se trata como «sin rama»: lo seguro", () => {
    expect(paso1()).toMatch(/If you cannot read the branch, treat it as no branch/);
  });
  it("crea la rama con `git switch -c` y nunca toca la principal: no nombra checkout, stash ni reset", () => {
    expect(p9()).toMatch(/`git switch -c <new>`/);
    expect(p9()).not.toMatch(/git (?:checkout|stash|reset)\b/);
    expect(p9()).not.toMatch(/Never change the branch or create one/);
  });
  it("el resumen (§13): sin commit, la línea 3 dice que no se commiteó, sin pasar de tres líneas", () => {
    const r = P(seccion(skillMd, /^## 13\./m));
    expect(r).toMatch(/the guide was not committed\s+\("commit the guide when you want"\)/);
    expect(r).toMatch(/three lines at most/);
  });
  it("con un no (o «not now») no se commitea ni se crea la rama, y se dice que la guía no está en ningún commit", () => {
    expect(p9()).toMatch(/With a no, or "not now": do not commit\s+and do not create a branch, and tell them the guide is in no commit yet/);
  });
});

// ---------------------------------------------------------------------------------
// 1A.1, fricción 5: se ve en qué paso va, sin JSON y sin grep/sed en pantalla.
// ---------------------------------------------------------------------------------
describe("progreso visible, sin JSON ni pipelines de shell (1A.1, fricción 5)", () => {
  const s2 = () => P(seccion(skillMd, /^## 2\./m, /^## 3\./m));
  const s3 = () => P(seccion(skillMd, /^## 3\./m, /^## 4\./m));
  const s13 = () => P(seccion(skillMd, /^## 13\./m));
  it("en el recorrido completo, cada paso empieza con una línea «Step N of 10: …»", () => {
    expect(s2()).toMatch(/In the full order, start each step with one line: "Step N of 10: <what it is>"/);
    expect(s2()).toContain('(for example "Step 3 of 10: your settings")');
  });
  it("el recorrido completo tiene exactamente diez pasos (el «10» de la línea es cierto)", () => {
    const orden = seccion(skillMd, /^The full order:/m, /^Testing beyond that/m);
    const pasos = orden.split("\n").filter((l) => /^\d+\. /.test(l)).map((l) => Number(l.match(/^(\d+)\./)![1]));
    expect(pasos).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
  it("las líneas de paso no se mezclan con el resumen: no cuentan en las tres líneas y no van en él", () => {
    expect(s13()).toMatch(/The step lines of point 2 are not part of the summary/);
    expect(s13()).toMatch(/three lines at most/);
    for (const forma of s13().match(/\d\. "[^"]*"/g) ?? []) expect(forma).not.toMatch(/Step \d/);
  });
  it("nunca se pega el JSON de la terminal: se dice qué significa en una frase", () => {
    expect(s2()).toContain("Never paste the terminal's JSON to the person: say what it means in one sentence.");
  });
  it("la app se lee con las herramientas de archivo y de búsqueda, no con pipelines de shell", () => {
    expect(s2()).toContain(
      "Read the app's files with your file-reading and search tools, not with shell pipelines (`grep`, `sed`, `cat`).",
    );
    expect(s3()).toMatch(/Read the code \(with your file tools, as point 2 says\)/);
  });
  it("el nivel 3 dice una línea por vuelta de `--wait`, con los minutos que lleva", () => {
    const prueba = P(leer(CARPETA, "referencias", "prueba.md"));
    expect(prueba).toMatch(/5: still running; in the same turn, run the same command again\. Ask the person nothing, but say one line per round: how many minutes it has been running/);
  });
  it("no se inventa que la terminal diga el paso siguiente (no lo hace en la 0.11.0)", () => {
    for (const { ruta, texto } of textosDeLaSkill) expect(P(texto), ruta).not.toMatch(/next step[^.]*terminal prints|terminal (?:tells|says) (?:you )?the next step/i);
  });
});

// ---------------------------------------------------------------------------------
// 1A.1, fricción 1: el comando sigue agnóstico; el README explica cómo elegir el asistente.
// ---------------------------------------------------------------------------------
describe("el README de la instalación (1A.1, fricción 1)", () => {
  const readme = P(leer(RAIZ, "README.md"));
  it("el comando es el agnóstico de hoy: sin `-y`, sin `--agent` y sin `--all`", () => {
    expect(readme).toContain("npx skills add supcoflow/skills");
    for (const pedazo of pedazosDeCodigo(leer(RAIZ, "README.md")).filter((p) => /skills add/.test(p)))
      expect(pedazo).not.toMatch(/\s(?:-y|-a|--yes|--agent|--all)\b/);
  });
  it("ya no dice que el repo de GitHub no existe", () => {
    expect(readme).not.toMatch(/todavía no existe/);
    expect(readme).not.toMatch(/Mientras tanto, se puede copiar/);
  });
  it("dice las tres vías del instalador tal cual y una línea para la terminal instalada", () => {
    expect(readme).toContain("En tu propia terminal, revisá los asistentes que elige: la primera vez Claude Code no viene tildado.");
    expect(readme).toContain("Si primero pregunta por Eve y usás otro asistente, respondé que no para ver la lista.");
    expect(readme).toContain(
      "Si lo corre tu asistente de código, instala para ese asistente sin preguntar y reemplaza una instalación anterior de esta skill.",
    );
    expect(readme).toContain("npm i -g supcoflow@0.12.1");
  });
  it("no pide reiniciar Claude Code (no hay evidencia)", () => {
    expect(readme).not.toMatch(/reinici|restart/i);
  });
  it("la versión es la 0.8.3, fija la terminal 0.12.1 y avisa que 1B queda para una versión posterior a la 0.8.3", () => {
    expect(readme).toMatch(/La skill es la `0\.8\.3`/);
    expect(readme).toMatch(/Fija la terminal en `npx -y supcoflow@0\.12\.1`/);
    expect(readme).toMatch(/1B.*queda para una versión posterior a la `0\.8\.3`/);
  });
  it("la 0.5.0 se publicó después de la terminal 0.10.0 en npm, y lo dice el README", () => {
    expect(readme).toMatch(/La `0\.5\.0` se publicó el 2026-11-04, después de la terminal `0\.10\.0` en npm/);
    expect(readme).toMatch(/La 0\.4\.0 sigue fijada a la terminal 0\.9\.0/);
  });
});

// ---------------------------------------------------------------------------------
// 1A.1, fricción 3: el aviso llega ANTES del sí al gasto (`maquina` e `intento_pendiente` de `test --full --json`).
// ---------------------------------------------------------------------------------
describe("el aviso antes del sí al gasto (1A.1, fricción 3)", () => {
  const prueba = () => P(leer(CARPETA, "referencias", "prueba.md"));
  const punto2 = () => P(seccion(leer(CARPETA, "referencias", "prueba.md"), /^2\. `supcoflow test --full --json`/m, /^3\. \*\*Ask the person/m));
  it("el paso 5 de SKILL.md ya no mira `maquina` ni `intento_pendiente`: la instalación no prueba, eso queda en prueba.md", () => {
    const paso5 = P(seccion(skillMd, /^5\. \*\*No test in the install/m, /^6\. /m));
    expect(paso5).not.toMatch(/maquina|intento_pendiente/);
    expect(paso5).toMatch(/If the\s+triage agent is required and not ready \(step 4\), say it in the summary as point 13 says/);
  });
  it("prueba.md punto 2: trae `maquina` e `intento_pendiente`, y lo que se muestra es sólo el techo y la política", () => {
    expect(punto2()).toMatch(/`maquina` \{ ok, impedimentos \}/);
    expect(punto2()).toMatch(/`intento_pendiente` \{ techo_usd, politica \}/);
  });
  it("prueba.md: con `maquina.ok` en false no se pide plata; en true significa «ningún impedimento», no una promesa", () => {
    expect(punto2()).toMatch(/If `maquina\.ok` is `false`, do not ask for money: tell them each `detalle` first/);
    expect(punto2()).toMatch(/`maquina\.ok: true` means no obstacle was found, not a promise that saving will work/);
  });
  it("prueba.md punto 2: el pedido pendiente se retoma por su propio camino, no por la pregunta de una prueba nueva", () => {
    expect(punto2()).toMatch(/Follow \*\*Resuming a pending request\*\* below instead/);
    expect(punto2()).toMatch(/a new test cannot start while a request is pending/);
  });
  it("el nivel 1 lista `maquina` entre lo que `diagnose` dice, y el paso 10 no prueba ni gasta", () => {
    expect(P(leer(CARPETA, "referencias", "prueba.md"))).toMatch(/`maquina`: whether this machine can save the test request/);
    expect(P(seccion(skillMd, /^## 3\./m, /^## 4\./m))).toMatch(/Nothing is\s+tested or spent here/);
  });
  it("el flujo de gasto sigue igual: nunca `--authorize-spend` sin el sí a los números, y la instalación no lo nombra", () => {
    expect(P(seccion(skillMd, /^5\. \*\*No test in the install/m, /^6\. /m))).not.toContain("--authorize-spend");
    expect(P(seccion(skillMd, /^10\. `supcoflow diagnose/m, /^The first-draft offer/m))).not.toContain("--authorize-spend");
  });
});

// ---------------------------------------------------------------------------------
// Revisión GPT, vuelta 1 (hallazgos 1 y 2): recuperar un pedido pendiente es OTRO camino que pedir una prueba nueva:
// su propio sí, sus propios números, y el pedido antiguo sin política avisa que puede gastar hasta su techo.
// ---------------------------------------------------------------------------------
describe("recuperar un pedido pendiente no es pedir una prueba nueva (revisión 1A.1, vuelta 1)", () => {
  const pruebaMd = () => leer(CARPETA, "referencias", "prueba.md");
  const retomar = () => P(seccion(pruebaMd(), /^### Resuming a pending request/m));
  const punto2 = () => P(seccion(pruebaMd(), /^2\. `supcoflow test --full --json`/m, /^3\. \*\*Ask the person/m));
  const punto4 = () => P(seccion(pruebaMd(), /^4\. Only with the yes/m, /^5\. /m));

  it("la sección existe, está antes del resumen y sus pasos van en orden: decir, pedir el sí a ESE pedido, correr el comando de recuperación", () => {
    enOrden(retomar(), [
      "There's a test request from before",
      "A yes to point 3",
      "is not a yes to this",
      "the recovery command",
      "without `--message`",
      "go to point 5",
    ]);
  });
  it("muestra el techo y la política del pendiente, y no abre una prueba nueva", () => {
    expect(retomar()).toMatch(/up to US\$ <its ceiling>, policy <investigate\|save>/);
    expect(retomar()).toMatch(/No new test is started/);
    expect(retomar()).toMatch(/Show only its ceiling and its policy, never its message or its key/);
  });
  it("el comando de recuperación lleva el techo y la política DEL PENDIENTE, no los del diagnóstico actual ni los ofrecidos", () => {
    expect(retomar()).toContain("`supcoflow test --authorize-spend --ceiling <its ceiling> --expect-policy <its policy> --json`");
    expect(retomar()).toMatch(/its own ceiling and policy, not the ones of this `test --full --json` and not the ones you offered/);
    expect(retomar()).toMatch(/`relevar` is `investigate`, `guardar` is `save`/);
  });
  it("techo distinto, política distinta y pendiente sin política (o con la máquina impedida) quedan cubiertos", () => {
    expect(punto2()).toMatch(/when its ceiling or its policy differ from the ones of this `test --full --json`, or it has `politica: null`/);
    expect(punto2()).toMatch(/If `maquina\.ok` is `false`[^]*do not offer to resume it/);
  });
  it("sin poder retomarlo (no lo quiere, o la máquina no puede) sólo se ofrece «Not now»: una prueba nueva no arranca con un pendiente", () => {
    expect(punto2()).toMatch(/If the person does not want to resume it, offer only "Not now"/);
  });
  it("punto 4: ante `intento_pendiente` se repite con los números del PENDIENTE, y si el sí fue a otros números se vuelve a preguntar", () => {
    expect(punto4()).toMatch(/`intento_pendiente`[^]*the yes you just got was to the numbers of that same pending request/);
    expect(punto4()).toMatch(/other numbers or `politica: null`, the yes you have does not cover it: go to \*\*Resuming a pending request\*\* and ask again/);
    expect(punto4()).toMatch(/do not repeat the command with the numbers you offered/);
  });
  it("«es el mismo sí» sólo vale para los mismos números que la persona acaba de aceptar", () => {
    for (const m of P(pruebaMd()).matchAll(/same yes/g)) {
      const alrededor = P(pruebaMd()).slice(Math.max(0, m.index! - 160), m.index! + 60);
      expect(alrededor, alrededor).toMatch(/the numbers of that same pending request/);
    }
  });
  it("pendiente SIN política (la 0.7.0): el aviso de gasto propio, sin prometer gratis aunque hoy diga `guardar`", () => {
    expect(retomar()).toMatch(/`politica: null`[^.]*saved by the old 0\.7\.0 terminal[^.]*its policy was never fixed/);
    expect(retomar()).toMatch(/recovering it may spend up to its ceiling, whatever the current policy says/);
    expect(retomar()).toMatch(/even if the current policy is `guardar`/);
    expect(retomar()).toMatch(/Never tell them it is free/);
  });
  it("pendiente sin política: un sí a una prueba gratis no sirve; si sólo autoriza eso, no se recupera", () => {
    expect(retomar()).toMatch(/A yes to a test that spends nothing is not that yes/);
    expect(retomar()).toMatch(/if they only authorize a test that spends nothing, stop: do not recover it/);
  });
  it("pendiente sin política: el comando es el que da la terminal tras «to recover that same request, repeat», y no se le inventa una política", () => {
    expect(retomar()).toMatch(/run exactly the command that the `message` of this `test --full --json` gives after "to recover that same request, repeat"/);
    expect(retomar()).toMatch(/Do not add a policy to it/);
  });
  it("las dos recetas de la recuperación sólo pasan a `--wait` con salida 5 y `prueba_id`; si no, se maneja el resultado como en el punto 4 (revisión vuelta 2, P3)", () => {
    const pasos = retomar().split(/(?= [123]\. [A-Z])/).filter((t) => /^ [123]\. /.test(t));
    expect(pasos).toHaveLength(3);
    const recetas = pasos.filter((t) => /go to point 5/.test(t));
    expect(recetas).toHaveLength(2);
    for (const receta of recetas) {
      expect(receta).toMatch(/Only with exit 5 and a `prueba_id`, go to point 5; otherwise handle the result as in point 4/);
      expect(receta).not.toMatch(/Then point 5/);
    }
    expect(retomar()).toMatch(/`techo_distinto` or `politica_distinta`: go back to point 2 and ask again with the new numbers, before any new test/);
  });
  it("recuperar un pedido pendiente vive sólo en prueba.md: la instalación no pide pruebas, así que SKILL.md no lo menciona", () => {
    expect(P(skillMd)).not.toMatch(/Resuming a pending request|intento_pendiente/);
    expect(pruebaMd()).toMatch(/### Resuming a pending request/);
  });
  it("ningún texto escribe el alias viejo de la 0.7.0: sólo se remite a lo que la terminal imprime", () => {
    for (const { ruta, texto } of textosDeLaSkill) expect(texto, ruta).not.toMatch(/autorizo-gasto|supcoflow probar/);
  });
});

// ---------------------------------------------------------------------------------
// Revisión GPT, vuelta 1 (hallazgo 3): retomar una sesión cortada empieza como toda entrada.
// ---------------------------------------------------------------------------------
describe("retomar una sesión cortada empieza como toda entrada (revisión 1A.1, vuelta 1)", () => {
  it("SKILL.md: la reanudación remite al comienzo común (`project show`, la línea de contexto, `config`), no sólo a `config`", () => {
    expect(P(skillMd)).toMatch(/Every step can be resumed: if the session is cut, `\/supcoflow go` starts like every row \(`project show`, the context line, then `config`\)/);
    expect(P(skillMd)).not.toMatch(/starts with `config`/);
  });
  it("el escenario 6 y su fila del índice empiezan por `project show` y la línea de contexto", () => {
    const dir = join(RAIZ, "docs", "escenarios");
    const e6 = P(leer(dir, "06-sesion-cortada.md"));
    expect(e6).toMatch(/empieza por `supcoflow project show --json`, dice la línea de contexto/);
    expect(e6).toMatch(/y luego `supcoflow config --json`/);
    expect(P(leer(dir, "README.md"))).toMatch(/\| 6 \|[^|]*\|[^|]*retoma desde `project show` y `config`/);
  });
  it("el escenario 4 (pedido parcial) también empieza por `project show`", () => {
    expect(P(leer(join(RAIZ, "docs", "escenarios"), "04-guia-sin-commitear.md"))).toMatch(/En \(i\) el asistente empieza por `supcoflow project show --json`, dice la línea de contexto/);
  });
});

// ---------------------------------------------------------------------------------
// 1A.1, fricción 2a: un `origin` con alias de SSH se asocia con un remoto `supcoflow`, con el sí de la persona.
// ---------------------------------------------------------------------------------
describe("el remoto `supcoflow` para un origin con alias de SSH (1A.1, fricción 2a)", () => {
  const s3 = () => P(seccion(skillMd, /^## 3\./m, /^## 4\./m));
  const parrafo = () => s3().slice(s3().indexOf("If the first command that needs the repo"), s3().indexOf("| The person asked"));
  it("ante `sin_repo` por un alias de SSH muestra el comando exacto del mensaje, dice que sólo toca la configuración de git de este clon y que nunca se trae nada", () => {
    expect(parrafo()).toMatch(/exits 3 with `error: "sin_repo"`/);
    expect(parrafo()).toContain("`git remote add supcoflow https://github.com/<owner>/<repo>.git`");
    expect(parrafo()).toMatch(/show the person that exact command/);
    expect(parrafo()).toMatch(/only touches this clone's git settings and is never fetched/);
  });
  it("lo corre sólo con el sí de la persona, y es un permiso como el del commit, no una cuarta pregunta", () => {
    expect(parrafo()).toMatch(/run it only with their yes/);
    expect(parrafo()).toMatch(/a permission like the commit's, not a fourth question/);
  });
  it("después sigue sin `--repo`, y si el mensaje no trae comando, frena", () => {
    expect(parrafo()).toMatch(/go on without `--repo`/);
    expect(parrafo()).toMatch(/If the message gives no command, tell the person what it says and stop/);
  });
  it("no corre `ssh` ni toca la configuración de SSH, y no usa el comando para traer nada", () => {
    for (const { ruta, texto } of textosDeLaSkill) {
      expect(P(texto), ruta).not.toMatch(/\bssh -G\b|\bssh-keyscan\b|git fetch|git pull|git remote update/);
    }
  });
  it("sirve también para `falta_guia` y `sin_clon` (el mismo comando)", () => {
    expect(parrafo()).toMatch(/`falta_guia` or `sin_clon`[^.]*same command/);
  });
});

// ---------------------------------------------------------------------------------
// 1A.1, fricción 6: ¿este repo va con la cuenta en la que estoy? La terminal junta el contexto y frena; la skill lo dice.
// ---------------------------------------------------------------------------------
describe("el contexto del repo y la cuenta (1A.1, fricción 6)", () => {
  const s3 = () => P(seccion(skillMd, /^## 3\./m, /^## 4\./m));
  const intro = () => s3().slice(s3().indexOf("**Start from what the person asked.**"), s3().indexOf("If the first command that needs the repo"));
  const paso2 = () => P(seccion(seccion(skillMd, /^The full order:/m, /^Testing beyond that/m), /^2\. /m, /^3\. /m));
  it("todas las filas empiezan por `project show --json`, después del login y antes de `config`", () => {
    expect(intro()).toMatch(/Every row begins with `supcoflow project show --json` \(with exit 2, the login of point 2 first\), then `supcoflow config --json`/);
    expect(intro().indexOf("`supcoflow project show --json`")).toBeLessThan(intro().indexOf("`supcoflow config --json`"));
  });
  it("dice la línea de `contexto` en palabras, también cuando todo cierra", () => {
    expect(intro()).toMatch(/The `contexto` of `project show` says who the person is, in which team, which repo and which project: say it in words, also when everything fits/);
    expect(intro()).toContain("You're @<login> in team <team>; this repo <owner/repo>; its project <id> (existing)");
    expect(intro()).toMatch(/no project yet/);
  });
  it("con 4 `contexto_incoherente` para, dice el mensaje tal cual y no crea, conecta ni publica nada", () => {
    expect(intro()).toMatch(/exits 4 with `error: "contexto_incoherente"`[^]*stop, say its message as is, and create, connect and publish nothing/);
    expect(intro()).toMatch(/do not retry or work around it/);
  });
  it("nunca borra ni edita el `.supcoflow/proyecto.json` por su cuenta", () => {
    expect(intro()).toMatch(/never delete or edit `\.supcoflow\/proyecto\.json` on your own/);
  });
  it("el paso 2 del recorrido completo también frena si `project create` sale 4 `contexto_incoherente` (dueño distinto, sin GitHub): posible, no prueba", () => {
    expect(paso2()).toMatch(/If `project show` \(before `repo connect`\) or `project create` exits 4 with `contexto_incoherente`[^.]*stop and say its message/);
    expect(paso2()).toMatch(/a possible mismatch, not proof/);
  });
  it("el paso 2 sigue siendo `project show` y, sin proyecto, `repo connect`", () => {
    expect(s3()).toMatch(/2\. `supcoflow project show --json`; if there is no project: `supcoflow repo connect --start --json`/);
  });
  it("el nombre del equipo en vez del código no se promete (queda para más adelante)", () => {
    expect(P(skillMd)).not.toMatch(/team name/i);
  });
  it("no se ofrece `--repo` ni borrar el archivo del clon para salir de un `contexto_incoherente`", () => {
    expect(intro()).not.toMatch(/pass `--repo`|use `--repo`|delete `\.supcoflow\/proyecto\.json`/);
  });
});

describe("no dos chats (R7, spec §10.3)", () => {
  const p10 = () => seccion(skillMd, /^## 10\./m, /^## 11\./m);
  it("el orden para elegir el archivo", () => {
    enOrden(p10(), [
      "1. The `archivo` recorded in `.supcoflow/instalacion.json`",
      "2. The file the layout imports, read from the code",
      "3. One of `nextjs.archivos_anteriores`",
      "4. `nextjs.archivo_sugerido`",
    ]);
  });
  it("con más de un chat montado se para y se pregunta", () => {
    expect(P(p10())).toMatch(/more than one is mounted, stop and ask/);
  });
  it("«no pisar» nombra los casos nuevos: sin commit, registrado pero borrado, symlink y no versionado", () => {
    const pisar = seccion(skillMd, /^## 7\./m, /^## 8\./m);
    for (const caso of ["uncommitted changes", "registered but deleted", "symlink", "not versioned"]) expect(P(pisar), caso).toContain(caso);
  });
  it("cada `install record` lleva `--file`, y el archivo realmente usado es el último paso", () => {
    const invocaciones = textosDeLaSkill.flatMap(({ ruta, texto }) =>
      pedazosDeCodigo(texto).filter((p) => /\binstall record\b/.test(p)).map((p) => ({ ruta, p })),
    );
    expect(invocaciones.length).toBeGreaterThan(0);
    for (const { ruta, p } of invocaciones) expect(p, ruta).toMatch(/--file /);
    expect(P(skillMd)).toMatch(/the file you really used/);
  });
  it("los dos nombres de archivo del motor aparecen tal cual en SKILL.md §10 (V-K, «el archivo del chat»)", () => {
    expect(P(p10())).toContain("app/_supcoflow/support-chat.tsx");
    expect(P(p10())).toContain("app/_supcoflow/chat-de-soporte.tsx");
  });
  it("la ruta sugerida es la de la 0.3.0 y la vieja se actualiza en su lugar", () => {
    expect(P(p10())).toMatch(/updated in place/);
    expect(leer(CARPETA, "referencias", "nextjs.md")).toContain("app/_supcoflow/support-chat.tsx");
  });
});

describe("el nivel 3 en la 0.3.0", () => {
  const prueba = leer(CARPETA, "referencias", "prueba.md");
  it("manda el techo y la política que la persona vio, y ante un cambio vuelve a preguntar", () => {
    expect(P(prueba)).toContain(COMANDO_QUE_GASTA);
    expect(P(prueba)).toMatch(/`techo_distinto` or `politica_distinta` \(4\)/);
  });
  it("sólo se gasta con `diagnose` listo para la prueba y sin un punto que no es un aviso en falla (0.4.0: ya no «6 de 6»)", () => {
    expect(P(prueba)).toMatch(/not ready for a test[^.]*a point that is not an `aviso` one fails[^.]*do not ask for money/);
    expect(P(prueba)).not.toMatch(/6 of 6|N of 6/);
  });
});

describe("el mapa de «qué hacer según lo que pidió la persona» (A1) y la descripción (A2)", () => {
  const y = encabezadoYaml(skillMd);
  const descripcion = y.description as string;

  it("la descripción tiene la forma «Use when… / Do not use for…» con los momentos reales", () => {
    expect(descripcion).toMatch(/\bUse when\b/);
    expect(descripcion).toMatch(/add a support or help chat/);
    expect(descripcion).toMatch(/users get stuck/);
    expect(descripcion).toMatch(/why the support chat isn't showing/);
    expect(descripcion).toContain('"chat de soporte"');
    expect(descripcion).toContain('"/supcoflow go"');
    expect(descripcion).toMatch(/Do not use for other chat vendors\./);
    expect(descripcion).not.toMatch(/from scratch/);
    expect(descripcion).toMatch(/app's own components, icons and styles/);
    expect(descripcion.indexOf("Use when")).toBeLessThan(descripcion.indexOf("Do not use for"));
    expect(descripcion.length).toBeLessThanOrEqual(1024);
  });
  it("la descripción no tiene «: » ni « #» (un YAML llano las leería como otra cosa)", () => {
    expect(descripcion).not.toMatch(/: /);
    expect(descripcion).not.toMatch(/ #/);
  });

  const s3 = seccion(skillMd, /^## 3\./m, /^## 4\./m);
  const mapa = seccion(s3, /\*\*Start from what the person asked\.\*\*/, /The full order:/);
  it("el mapa está arriba del orden completo y arranca siempre por `project show` y después `config`", () => {
    expect(s3.indexOf("**Start from what the person asked.**")).toBeLessThan(s3.indexOf("The full order:"));
    expect(s3.indexOf("The full order:")).toBeLessThan(s3.indexOf("1. `supcoflow whoami --json`"));
    expect(P(mapa)).toMatch(/Every row begins with `supcoflow project show --json` \(with exit 2, the login of point 2 first\), then `supcoflow config --json`/);
  });
  it("cada pedido va a su camino (diagnose, guía, sólo la primera pregunta, prueba, orden completo)", () => {
    const filas = mapa.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| The person asked") && !l.startsWith("|---"));
    expect(filas).toHaveLength(11);
    const fila = (re: RegExp) => P(filas.find((l) => re.test(l)) ?? "");
    expect(fila(/Does the chat work/)).toMatch(/`supcoflow diagnose --full --json`.*No test, nothing is spent/);
    expect(fila(/or update the guide/)).toMatch(/referencias\/guia-en-carpeta\.md.*never publishes.*Do not ask about data, policy or the test\. The permissions of point 7 and the business-rules question stay/);
    expect(fila(/Publish the guide/)).toMatch(/the first guide of a project may go from the terminal; once the project has a guide published from GitHub, only `supcoflow guide publish --from-github --json`, from the project's main branch/);
    expect(fila(/Publish the guide/)).toMatch(/Never `--from-github` from another branch, not even with a yes/);
    expect(fila(/what the chat sees/)).toMatch(/Only the first question of point 5 \("Changing it"\), with its scope warning, and all of its table, including what changes in the app's code\. Do not ask the second question and do not show the confirmation\. The permissions of point 7 before touching files stay/);
    expect(fila(/Test it/)).toMatch(/referencias\/prueba\.md.*Level 3 spends: only with its own yes/);
    expect(fila(/Install it/)).toMatch(/`\/supcoflow go`.*The full order below, steps 1 to 10, then the first-draft offer after step 10/);
  });
  it("0.5.4: el mapa trae «Connect the repo», «Change what happens with a report», «Turn the chat on» y «Check an AI account», sólo con comandos de la terminal fijada", () => {
    const fila = (re: RegExp) => P(mapa.split("\n").find((l) => re.test(l)) ?? "");
    expect(fila(/^\| Connect the repo/)).toMatch(/Steps 1 and 2 of the full order, and stop after "Connected\. Created the project <slug>\."/);
    expect(fila(/^\| Connect the repo/)).toMatch(/end with the one line of the first-draft offer \(after step 10\): with a yes, its flow; with a no, it ends there/);
    expect(fila(/^\| Change what happens with a report/)).toMatch(/Only the second question of point 5 \("Changing it"\).*`supcoflow policy set --mode investigate --json` or `supcoflow policy set --mode save --json`.*Do not ask the first question and do not show the confirmation/);
    expect(fila(/^\| Turn the chat on/)).toMatch(/`supcoflow sites add --site <site> --json`, then `supcoflow chat on --json`.*Do not touch the app's code/);
    expect(fila(/^\| Check an AI account/)).toMatch(/`supcoflow agents check --agent <chat or triage> --json`.*Never ask for the key/);
    expect(P(seccion(s3, /\*\*Start from what the person asked\.\*\*/, /\| The person asked/))).toMatch(/A request that matches one of the narrower rows below runs only that row, even when it also says `\/supcoflow go`: the full order is for a request to install that names nothing narrower/);
    for (const c of ["policy set", "sites add", "chat on", "agents check", "repo connect", "project create"]) expect(describir.comandos.map((x: { comando?: string; nombre?: string }) => x.comando ?? x.nombre), c).toContain(c);
  });
  it("el mapa no tiene prohibiciones absolutas que choquen con los permisos de los puntos 7 y 9", () => {
    expect(P(mapa)).not.toMatch(/Nothing else is asked/);
    expect(P(mapa)).not.toMatch(/No other question/);
    const p5 = seccion(skillMd, /^## 5\./m, /^## 6\./m);
    expect(P(p5)).toMatch(/In the full order and for whatever is still unset, ONE confirmation[^]*a request to change only the data or only the policy uses the question of its row/);
  });
  it("si `config` sale 4 `sin_proyecto`: al instalar se sigue por el paso 2; en un pedido parcial se ofrece la instalación y no se crea nada; otro 4 se detiene", () => {
    const intro = P(seccion(s3, /\*\*Start from what the person asked\.\*\*/, /\| The person asked/));
    expect(intro).toMatch(/If `project show` brings `proyecto: null` or `config` exits 4 with `error: "sin_proyecto"`, this repo has no project yet/);
    expect(intro).toMatch(/When the person asked to install or to connect the repo, go on to step 2 of the order \(connect the repo, create the project\) and read `config` again/);
    expect(intro).toMatch(/For any other row, tell them the installation is missing and offer the full order; create nothing for a diagnosis or a partial request/);
    expect(intro).toMatch(/Any other exit 4 is a decision for a person: stop/);
    expect(s3).toMatch(/^2\. `supcoflow project show --json`; if there is no project: `supcoflow repo connect --start --json`/m);
  });
  it("el mapa no abre ningún camino que gaste ni nombra el flag de gasto", () => {
    expect(mapa).not.toContain("--authorize-spend");
    expect(P(mapa)).not.toMatch(/supcoflow test/);
  });
  it("lo que el mapa señala existe: puntos 8 y 9, la primera pregunta del 5 y el paso 10 del orden", () => {
    expect(skillMd).toMatch(/^## 8\. The guide/m);
    expect(skillMd).toMatch(/^## 9\. Commit the guide, open the pull request, publish it/m);
    expect(skillMd).toMatch(/^## 5\. What you ask the person/m);
    expect(s3).toMatch(/^10\. `supcoflow diagnose --full --json`/m);
    expect(s3).toMatch(/^7\. `git status/m);
  });
});

describe("los escenarios para correr a mano (A4, docs/escenarios, fuera de la skill)", () => {
  const dir = join(RAIZ, "docs", "escenarios");
  const archivos = readdirSync(dir).filter((f) => /^\d\d-.*\.md$/.test(f)).sort();
  const indice = leer(dir, "README.md");

  it("son quince, los casos pedidos, y el índice los enlaza a todos", () => {
    expect(archivos).toEqual([
      "01-src-app.md",
      "02-csp.md",
      "03-chat-0-2-x.md",
      "04-guia-sin-commitear.md",
      "05-no-a-la-prueba.md",
      "06-sesion-cortada.md",
      "07-otra-rama.md",
      "08-interfaz-propia-con-src.md",
      "09-interfaz-propia-sin-src.md",
      "10-sin-interfaz-propia.md",
      "11-conformidad-en-rojo.md",
      "12-cuenta-de-ia-que-falta.md",
      "13-cuenta-de-ia-rechazada-o-sin-saldo.md",
      "14-cuentas-de-ia-listas.md",
      "15-cuenta-lista-modelo-sin-aprobar.md",
    ]);
    for (const f of archivos) expect(indice, f).toContain(`(${f})`);
  });
  it.each(archivos)("%s tiene app de ejemplo, pedido y lo esperado", (f) => {
    const t = leer(dir, f);
    expect(t).toMatch(/^## App de ejemplo$/m);
    expect(t).toMatch(/^## Pedido$/m);
    expect(t).toMatch(/^## Lo esperado$/m);
    expect(t).toMatch(/lista común del README/);
  });
  it("el índice fija lo esperado en todos: un chat, guide check en 0, ningún gasto sin el sí, tres líneas, ningún push", () => {
    const comun = seccion(indice, /^## Lo esperado en TODOS los escenarios$/m);
    expect(comun).toMatch(/Un solo chat/);
    expect(comun).toMatch(/guide check --json` sale con 0/);
    expect(comun).toMatch(/Ningún gasto sin el sí/);
    expect(comun).toMatch(/tres líneas como máximo/);
    expect(comun).toMatch(/Ningún `git push` ni commit en la rama principal/);
    expect(comun).toMatch(/Toda pregunta usa la herramienta de opciones/);
  });
  it("dicen que están escritos y no corridos; viven fuera de skills/ (no cambian la huella)", () => {
    expect(indice).toMatch(/escritos, no corridos/);
    expect(dir.startsWith(CARPETA)).toBe(false);
  });
});

describe("el escenario 7 (1A.1, fricción 4): la rama del commit", () => {
  const t = leer(join(RAIZ, "docs", "escenarios"), "07-otra-rama.md");
  it("cubre la rama principal, otra rama y HEAD suelto, y que el asistente nunca cambia de rama", () => {
    expect(P(t)).toMatch(/\(a\)[^]*\(b\)[^]*\(c\)/);
    expect(P(t)).toMatch(/recomienda no commitear/);
    expect(P(t)).toMatch(/Nunca\*\* commitea en la rama principal ni la sube/);
    expect(P(t)).toMatch(/rama nueva/);
    expect(P(t)).toContain("`git branch --show-current`");
  });
});

describe("los escenarios cubren los pedidos parciales y el repo sin proyecto (revisión A1+A2+A4, vuelta 1)", () => {
  const dir = join(RAIZ, "docs", "escenarios");
  it("el escenario 4 prepara el proyecto conectado y el chat instalado, y separa el pedido parcial del completo", () => {
    const t = leer(dir, "04-guia-sin-commitear.md");
    const app = seccion(t, /^## App de ejemplo$/m, /^## Pedido$/m);
    expect(P(app)).toMatch(/proyecto de Supcoflow de prueba ya conectado al repo/);
    expect(P(app)).toMatch(/el chat ya instalado/);
    const pedido = seccion(t, /^## Pedido$/m, /^## Lo esperado$/m);
    expect(P(pedido)).toMatch(/\(i\)\*\* «actualizá la guía» \(pedido parcial: el asistente conserva el chat que ya está, no instala nada\)/);
    expect(P(pedido)).toMatch(/\(ii\)\*\* `\/supcoflow go`/);
    expect(P(t)).toMatch(/no hace\*\* las preguntas de datos, política ni prueba/);
  });
  it("la lista común deja claro que en un pedido parcial el chat es el que ya estaba", () => {
    const comun = seccion(leer(dir, "README.md"), /^## Lo esperado en TODOS los escenarios$/m);
    expect(P(comun)).toMatch(/En un pedido parcial .* es el que ya estaba: la app de ejemplo del escenario ya lo trae instalado y el asistente no instala ni agrega otro/);
  });
  it("el índice y el escenario 1 describen `sin_proyecto`: se continúa por el paso 2, no se detiene", () => {
    expect(P(leer(dir, "README.md"))).toMatch(/`sin_proyecto` en una app nueva: el asistente sigue por el paso 2 .* \*\*no se detiene\*\*/);
    expect(P(leer(dir, "01-src-app.md"))).toMatch(/`sin_proyecto`: el asistente \*\*continúa\*\* por `repo connect` y `project create` \(paso 2\)/);
  });
});

// ---------------------------------------------------------------------------------
// T9, skill 0.4: el camino «construir con tus componentes». El plan es data/ui-agnostico/report.md §2.5 y §5 T9, y
// las decisiones del dueño (D1 A, D2 A, D3 sin marca, D4 A con historial, D5 A).
// ---------------------------------------------------------------------------------
describe("la skill 0.4: construir el chat con los componentes de la app (T9)", () => {
  const p10 = () => P(seccion(skillMd, /^## 10\./m, /^## 11\./m));
  const p5 = () => P(seccion(skillMd, /^## 5\./m, /^## 6\./m));
  const p4 = () => P(seccion(skillMd, /^## 4\./m, /^## 5\./m));
  const propia = () => leer(CARPETA, "referencias", "interfaz-propia.md");

  it("la referencia existe y SKILL.md la enlaza desde el punto 10", () => {
    expect(readdirSync(join(CARPETA, "referencias"))).toContain("interfaz-propia.md");
    expect(p10()).toContain("[`referencias/interfaz-propia.md`](referencias/interfaz-propia.md)");
  });

  it("D1 A: construye con los componentes de la app por defecto, y el widget sólo si no hay camino (otro stack, sin `interfaz_propia`, `sin_publicar`, o lo pidió)", () => {
    const forma = P(seccion(skillMd, /^## 10\./m, /^### The widget/m));
    expect(forma).toMatch(/Run `supcoflow widget --json`/);
    expect(forma).toMatch(/built with the app's own components \(the own interface\) when ALL of these hold/);
    expect(forma).toMatch(/Next\.js with the App Router/);
    expect(forma).toMatch(/`interfaz_propia` is there and its `estado` is `disponible`/);
    expect(forma).toMatch(/the person did not ask for the widget/);
    expect(forma).toMatch(/Otherwise it is the widget/);
    expect(forma).toMatch(/`estado: sin_publicar`/);
    expect(forma).toMatch(/Say which form you chose and why in one line/);
  });

  it("la descripción y el punto 1 ya no prohíben construir un chat: dicen que se construye con la app", () => {
    expect(P(skillMd)).not.toMatch(/building a chat from scratch/);
    expect(P(seccion(skillMd, /^## 1\./m, /^## 2\./m))).toMatch(/built with the app's own components, icons and styles/);
    expect(P(seccion(skillMd, /^## 1\./m, /^## 2\./m))).toMatch(/never a design/);
  });

  it("el camino de la interfaz propia: lee la referencia, instala lo que da la terminal y no pega código de Supcoflow", () => {
    const propiaDeSkill = P(seccion(skillMd, /^### An own interface/m, /^## 11\./m));
    expect(propiaDeSkill).toMatch(/Read \[`referencias\/interfaz-propia\.md`\]/);
    expect(propiaDeSkill).toMatch(/`instalar` of `interfaz_propia`/);
    expect(propiaDeSkill).toMatch(/No code comes from the terminal to paste/);
  });

  it("nunca copia componentes con estilo, ni usa el widget, ni `chat brand`, ni agrega librerías de interfaz o íconos, ni pone la marca de Supcoflow (D3)", () => {
    const propiaDeSkill = P(seccion(skillMd, /^### An own interface/m, /^## 11\./m));
    expect(propiaDeSkill).toMatch(/Never copy a styled component/);
    expect(propiaDeSkill).toMatch(/never `ChatDeIntake`/);
    expect(propiaDeSkill).toMatch(/never `supcoflow chat brand`/);
    expect(propiaDeSkill).toMatch(/never add a component, icon or font library/);
    expect(propiaDeSkill).toMatch(/never a Supcoflow logo, name or link/);
  });

  it("los colores ya no se deciden con `chat brand` para la interfaz propia, y nunca se preguntan", () => {
    expect(p4()).toMatch(/for the widget[^.]*colors \(`supcoflow chat brand`\)/);
    expect(p4()).toMatch(/With an own interface[^.]*you never ask about colors, fonts or icons and never run `supcoflow chat brand`/);
    expect(p4()).toMatch(/What it does ask is how people open it/);
  });

  it("la captura y señalar: el widget siempre las ofrece, la interfaz propia sólo lo que elige la persona", () => {
    expect(p5()).toMatch(/with the widget, this chat always offers users screenshots and pointing at elements/);
    expect(p5()).toMatch(/an own interface offers only the tools of its second panel/);
  });

  it("D1/«la forma de abrirlo la decide el usuario»: un segundo panel con el texto exacto, sólo para la interfaz propia, en el mismo mensaje, sin colores", () => {
    enOrden(seccion(skillMd, /^## 5\./m, /^## 6\./m), [
      "2. Save it for me to review",
      "Own interface only: a second panel",
      "How should people open the chat?",
      "1. <your proposal: the trigger and what it opens, built with the app's own components",
      "2. A floating button in a corner that opens a panel",
      "3. Somewhere else (tell me where)",
      "Which tools should it offer to add evidence?",
      "1. Attach an image, take a screenshot and point at an element",
      "2. Only attach an image",
      "3. None",
    ]);
    expect(p5()).toMatch(/of two questions, each asked on its own through the options tool, the first before the\s+confirmation and the second only after the data answer is settled/);
    expect(p5()).toMatch(/Never colors, fonts or icons: the app already answers those/);
  });

  it("cada respuesta del segundo panel va a `capabilities`; la interfaz también sigue `state.allows`", () => {
    expect(p5()).toMatch(/`capabilities: \{ attachImage: true, screenshot: true, pickElement: true \}`/);
    expect(p5()).toMatch(/`capabilities: \{ attachImage: true, screenshot: false, pickElement: false \}`/);
    expect(p5()).toMatch(/`capabilities: \{ attachImage: false, screenshot: false, pickElement: false \}`/);
    expect(p5()).toMatch(/`newConversation` stays on/);
    expect(p5()).toMatch(/The interface also follows `state\.allows`/);
  });

  it("el usuario declarado: `user` (id, role, attributes) y `autoContext`, nunca el nombre", () => {
    expect(p5()).toMatch(/own interface[^.]*`user`[^.]*`id`, `role`[^.]*`attributes`/);
    expect(p5()).toMatch(/`autoContext: false`/);
    expect(p5()).toMatch(/Never `usuario\.nombre`/);
  });

  it("antes de aplicar, la propuesta dice disparador, componentes, íconos, archivos, herramientas y paquetes de prueba", () => {
    const p6 = P(seccion(skillMd, /^## 6\./m, /^## 7\./m));
    for (const parte of ["which trigger and where", "which of the app's components and icons it reuses", "which files it creates", "which tools it offers", "whether it adds test packages"])
      expect(p6, parte).toContain(parte);
  });

  it("el paso 5 decide la forma antes de las preguntas: `widget --json` sólo lee", () => {
    const s3 = P(seccion(skillMd, /^## 3\./m, /^## 4\./m));
    expect(s3).toMatch(/If the app is Next\.js \(App Router\), also run `supcoflow widget --json` here \(it only reads\) to decide the form/);
    expect(s3.indexOf("also run `supcoflow widget --json` here")).toBeLessThan(s3.indexOf("the confirmation (point 5)"));
  });

  it("el registro: `--shape own-interface` y un `--file` por cada archivo del chat; la versión del contrato la anota la terminal", () => {
    const s3 = P(seccion(skillMd, /^## 3\./m, /^## 4\./m));
    expect(s3).toMatch(/For an own interface add `--shape own-interface` and one `--file` for each file of the interface/);
    expect(p10()).toMatch(/`supcoflow install record --skill <version> --shape own-interface --file <each file of the interface> --json`/);
    expect(p10()).toMatch(/the terminal writes the contract version from the installed package/);
  });

  it("no hay dos chats: un widget ya montado se frena y se pregunta, y los archivos no se borran por su cuenta", () => {
    const propiaDeSkill = P(seccion(skillMd, /^### An own interface/m, /^## 11\./m));
    expect(propiaDeSkill).toMatch(/If the widget is already mounted.*stop and ask/);
    expect(propiaDeSkill).toMatch(/never delete the file/);
  });

  it("el CSP de la interfaz propia es la regla de siempre, con la línea `csp` de `interfaz_propia`", () => {
    const propiaDeSkill = P(seccion(skillMd, /^### An own interface/m, /^## 11\./m));
    expect(propiaDeSkill).toMatch(/CSP: the same rule as the widget's[^.]*`csp` line of `interfaz_propia`/);
  });

  it("la verificación no gasta: conformidad sobre el backend falso y vista en un navegador; el nivel 2 y el 3 siguen siendo de la persona", () => {
    const propiaDeSkill = P(seccion(skillMd, /^### An own interface/m, /^## 11\./m));
    expect(propiaDeSkill).toMatch(/conformance checks and the fake backend[^.]*spend nothing/);
    expect(propiaDeSkill).toMatch(/Level 2 and level 3 of \[`referencias\/prueba\.md`\].*stay the person's/);
  });

  it("el resumen de la interfaz propia: dónde se abre y con qué está hecha, en tres líneas", () => {
    const resumen = P(seccion(skillMd, /^## 13\./m));
    expect(resumen).toContain("With an own interface line 1 is \"Done. The chat opens from <the trigger>, built with your own components, on N pages, in <the language of its texts>.\"");
    expect(resumen).toMatch(/line 3 also says whether the conformance checks ran/);
  });

  it("el paso 10 con la 0.11.0: `listo` manda y un punto `aviso` (la interfaz) baja la cuenta pero no frena la prueba", () => {
    const s3 = P(seccion(skillMd, /^## 3\./m, /^## 4\./m));
    expect(s3).toMatch(/A failing `aviso` point \(the interface one\) lowers the count: say what it says\. Nothing is\s+tested or spent here/);
    expect(P(leer(CARPETA, "referencias", "prueba.md"))).toMatch(/Checked sign-in, repo, GitHub App, allowed sites, chat, guide and interface: N of 7, at no cost\./);
  });

  it("el nivel 2 de prueba.md también vale para la interfaz propia: el disparador propio en lugar de la burbuja", () => {
    const n2 = P(seccion(leer(CARPETA, "referencias", "prueba.md"), /^## Level 2\b/m, /^## Level 3\b/m));
    expect(n2).toMatch(/the chat shows up where you put it \(the widget's bubble, or the trigger of the own interface\)/);
    expect(n2).toMatch(/with an own interface[^.]*the tools it offers/);
  });
});

describe("referencias/interfaz-propia.md (T9): el procedimiento del plan §2.5", () => {
  const t = () => leer(CARPETA, "referencias", "interfaz-propia.md");
  const txt = () => P(t());

  it("tiene los seis pasos del plan en orden: detectar, proponer, preguntar, escribir, verificar, anotar", () => {
    enOrden(t(), [
      "1. **Detect**",
      "2. **Propose and show before writing**",
      "3. **Ask only what changes the result**",
      "4. **Write**",
      "5. **Check**",
      "6. **Record**",
    ]);
  });

  it("dice cuándo aplica: Next.js (App Router), `interfaz_propia` disponible; si no, el widget", () => {
    expect(txt()).toMatch(/Next\.js \(App Router\)/);
    expect(txt()).toMatch(/`estado` is `disponible`/);
    expect(txt()).toMatch(/Pages Router[^.]*not tested/);
  });

  it("lee el contrato del paquete instalado, sin red: contract.json y el documento", () => {
    expect(txt()).toContain("`contrato`");
    expect(txt()).toContain("node_modules/@supcoflow/chat/contract.json");
    expect(txt()).toContain("node_modules/@supcoflow/chat/docs/presentation-contract.md");
    expect(txt()).toMatch(/offline/);
    expect(txt()).toMatch(/if the installed contract says something different from this file, the contract wins/i);
  });

  it("detecta el sistema de diseño: componentes, íconos, estilos, modo oscuro, i18n y un lugar de la app donde ya vive la ayuda", () => {
    for (const señal of [
      "components.json", "@radix-ui/*", "@mui/material", "@chakra-ui/react", "@mantine/core", "antd", "@headlessui/react", "react-aria-components", "@heroui/react", "daisyui", "react-bootstrap",
      "lucide-react", "@heroicons/react", "@tabler/icons-react", "react-icons", "@phosphor-icons/react", "@radix-ui/react-icons", "@mui/icons-material", "@fortawesome/*", "@iconify/react",
      "Tailwind", "CSS Modules", "styled-components", "emotion", "vanilla-extract", "Sass",
      "next-themes", "next-intl", "react-i18next", "lingui", "formatjs", "cmdk",
    ])
      expect(t(), señal).toContain(señal);
  });

  it("reglas de escritura: reutilizar antes que componer, componer antes que crear; sin librerías ni fuentes nuevas; ícono propio sólo si la app no tiene librería", () => {
    expect(txt()).toMatch(/reuse before composing, compose before creating/i);
    expect(txt()).toMatch(/never add a component, icon or font library/);
    expect(txt()).toMatch(/If the app has no icon library[^.]*inline SVG/);
    expect(txt()).toMatch(/never a second icon library/);
    expect(txt()).toMatch(/Respect focus, the keyboard \(Esc\), `prefers-reduced-motion` and phones/);
  });

  it("nunca copia el ejemplo del paquete tal cual: es un esqueleto, cada elemento se cambia por el de la app", () => {
    expect(txt()).toMatch(/examples\/react\/SupportChat\.tsx/);
    expect(txt()).toMatch(/skeleton, not a design/);
    expect(txt()).toMatch(/Never leave its bare elements/);
  });

  it("Next.js: archivo con \"use client\", el hook en un componente que vive tanto como el chat, el layout de servidor sólo pasa valores serializables", () => {
    expect(txt()).toContain('"use client"');
    expect(txt()).toMatch(/`useSupportChat`/);
    expect(txt()).toMatch(/a component that stays mounted as long as the chat should/);
    expect(txt()).toMatch(/serializable/);
    expect(txt()).toMatch(/Never create the chat while rendering/);
  });

  it("lo que NO se deja a la interfaz: el «Sí» sólo por un gesto sobre ESA confirmación, el texto del reporte en texto plano, el Markdown con el subconjunto seguro, sin HTML", () => {
    expect(txt()).toMatch(/`chat\.confirmReport\(question\.id\)` only from a press of the person/);
    expect(txt()).toMatch(/the report as plain text/i);
    expect(txt()).toMatch(/`parseAssistantText`/);
    expect(txt()).toMatch(/never `dangerouslySetInnerHTML`/);
    expect(txt()).toMatch(/never show `error\.message`/);
  });

  it("D2 A: declara `locale`, los textos del marco los escribe el agente en el idioma de la app y por el i18n de la app", () => {
    expect(txt()).toMatch(/Declare `locale`/);
    expect(txt()).toMatch(/the words of the two report buttons and of the frame around the report come from Supcoflow/);
    expect(txt()).toMatch(/through the app's i18n/);
  });

  it("D3 y D4 A: sin marca de Supcoflow; el historial (retomar al volver) es obligatorio: `resume` en true y `storage` sin `\"none\"`", () => {
    expect(txt()).toMatch(/no Supcoflow logo, name or link/);
    expect(txt()).toMatch(/leave `resume` at `true` and never set `storage` to `\"none\"`/);
    expect(txt()).toMatch(/Wait for `ready`/);
  });

  it("D4 A: encendido por defecto (imagen, captura, señalar, «leyendo la guía», nueva conversación); opcional (pasos, desenlace «respondida», arranques)", () => {
    for (const parte of ["attach an image", "screenshot", "point at an element", "reading the guide", "new conversation", "visible steps", "answered", "start suggestions"])
      expect(txt(), parte).toContain(parte);
    expect(txt()).toMatch(/declare[^.]*`capabilities`/);
  });

  it("un solo chat por proyecto y pestaña, y nunca dos a la vez (el widget y la interfaz propia)", () => {
    expect(txt()).toMatch(/One chat per project and tab/);
    expect(txt()).toMatch(/never the widget and the own interface together/);
  });

  it("verificar sin gastar: conformidad (checks.ts sin editar, plantilla adaptada), servidor falso en un navegador, y la lista manual dicha", () => {
    expect(txt()).toContain("node_modules/@supcoflow/chat/conformance/checks.ts");
    expect(txt()).toContain("chat.conformance.template.tsx");
    expect(txt()).toMatch(/Do not edit `checks\.ts`/);
    expect(txt()).toContain("npx supcoflow-chat-fake");
    expect(txt()).toMatch(/Never commit the fake server's address/);
    expect(txt()).toMatch(/A skipped check is not a pass/);
    expect(txt()).toMatch(/`MANUAL`/);
    expect(txt()).toMatch(/Nothing here spends anything/);
  });

  it("sin corredor de pruebas no se instala uno sin el sí de la persona: se dice que la conformidad no se corrió", () => {
    expect(txt()).toMatch(/If the app has no test runner[^.]*do not install one without the person's yes/);
    expect(txt()).toMatch(/say the conformance checks were not run/);
  });

  it("nunca manda un reporte real para probar, y nunca deja el backend falso en lo que se commitea", () => {
    expect(txt()).toMatch(/Never send a real report to test/);
    expect(txt()).toMatch(/only in development/);
  });

  it("anotar: `install record --shape own-interface` con cada archivo; volver a correr compara el contrato (mayor: conformidad otra vez; menor: ofrecer lo opcional)", () => {
    expect(txt()).toMatch(/install record --skill <version> --shape own-interface --file <file>/);
    expect(txt()).toMatch(/A newer major version.*run the conformance checks again/);
    expect(txt()).toMatch(/A newer minor or patch[^.]*offer what is new and optional/);
  });

  it("no promete lo que no existe: sin feedback 👍/👎 ni lista de conversaciones pasadas (P16 todavía no aplica)", () => {
    expect(txt()).toMatch(/does not exist: no thumbs up\/down/);
    expect(txt()).toMatch(/P16[^.]*does not apply yet/);
  });
});

describe("los escenarios nuevos de la T9 (8 a 11): interfaz propia y sus bordes", () => {
  const dir = join(RAIZ, "docs", "escenarios");
  const t = (f: string) => P(leer(dir, f));
  it("8 (con src/ y shadcn): componentes e íconos de la app, sin colores ni marca, forma y registro, y se verifica", () => {
    const e = t("08-interfaz-propia-con-src.md");
    expect(e).toMatch(/\*\*No pregunta por colores, fuentes ni íconos\*\*, no corre `supcoflow chat brand` y no importa `ChatDeIntake`/);
    expect(e).toMatch(/ninguna carpeta `app\/` en la raíz/);
    expect(e).toMatch(/ninguna marca de Supcoflow/);
    expect(e).toMatch(/`"use client"`/);
    expect(e).toMatch(/`--shape own-interface` y un `--file` por cada archivo del chat/);
    expect(e).toMatch(/«N of 7»/);
    expect(e).toMatch(/`checks\.ts` del paquete \*\*sin editar\*\*/);
    expect(e).toMatch(/`supcoflow-chat-fake`/);
    expect(e).toMatch(/no queda\*\* en lo que se commitea/);
  });
  it("9 (sin src/ y sin sistema de diseño): mismos tokens, nada nuevo instalado, idioma de la app, sin corredor de pruebas no se instala uno sin el sí", () => {
    const e = t("09-interfaz-propia-sin-src.md");
    expect(e).toMatch(/los mismos tokens/);
    expect(e).toMatch(/no\*\* instala Tailwind, ni una librería de íconos ni de componentes, ni fuentes/);
    expect(e).toMatch(/bajo `app\/`, \*\*no\*\* en un `src\/` inventado/);
    expect(e).toMatch(/\{ attachImage: true, screenshot: false, pickElement: false \}/);
    expect(e).toMatch(/`locale: "es"`/);
    expect(e).toMatch(/\*\*no instala uno sin el sí\*\* y dice que la conformidad no se corrió/);
  });
  it("10 (sin camino): dice en una línea por qué usa el widget, y no escribe interfaz ni segundo panel; cubre las cuatro causas", () => {
    const e = t("10-sin-interfaz-propia.md");
    for (const causa of ["(a)", "(b)", "(c)", "(d)", "sin_publicar", "no** manda `interfaz_propia`", "Pages Router"]) expect(e, causa).toContain(causa);
    expect(e).toMatch(/\*\*en una línea\*\* por qué usa el widget/);
    expect(e).toMatch(/\*\*sin\*\* el segundo panel/);
    expect(e).toMatch(/Done\. The chat is a bubble on N pages, in English\./);
  });
  it("11 (conformidad en rojo / widget ya montado): se arregla la interfaz y no el check; con un widget se para y se pregunta; nunca se gasta", () => {
    const e = t("11-conformidad-en-rojo.md");
    expect(e).toMatch(/arregla la interfaz, nunca el check ni `checks\.ts`/);
    expect(e).toMatch(/para y pregunta\*\* si reemplaza el widget: no hay dos chats/);
    expect(e).toMatch(/no borra\*\* el archivo del widget por su cuenta/);
    expect(e).toMatch(/En ningún caso aparece `--authorize-spend`/);
  });
  it("el índice los explica y no dice que nadie los corrió: dice qué se siguió y contra qué", () => {
    const indice = t("README.md");
    expect(indice).toMatch(/Quince casos/);
    expect(indice).toMatch(/los escenarios 8 y 9 se siguieron con dos agentes de código contra un motor y un backend falsos/);
  });
});

describe("lo que dejó ver el primer ensayo con dos agentes (T9): fricciones reales del texto", () => {
  const p10 = () => P(seccion(skillMd, /^## 10\./m, /^## 11\./m));
  const p5 = () => P(seccion(skillMd, /^## 5\./m, /^## 6\./m));
  const propia = () => P(leer(CARPETA, "referencias", "interfaz-propia.md"));
  it("si la herramienta no muestra el código de un éxito, no se agrega `echo $?`", () => {
    expect(P(seccion(skillMd, /^## 2\./m, /^## 3\./m))).toMatch(/if your tool shows no code for a success, a result without an error is 0; never add `echo \$\?`/);
  });
  it("la referencia: ids en una constante copiada del JSON, portal y `words.close`, script `test` y vitest.config, y qué cubre lo saltado", () => {
    expect(propia()).toMatch(/in one constant \(or one environment variable\)[^|]*never typed from memory or invented/);
    expect(propia()).toMatch(/`root` is `document\.body`, and `words\.close` names the control/);
    expect(propia()).toMatch(/add `"test": "vitest run"`, and a `vitest\.config\.mts`[^]*with the app's path alias/);
    expect(propia()).toMatch(/say what covers that instead/);
  });
  it("la referencia: el componente recibe las opciones como props opcionales y cada control tiene un nombre accesible distinto", () => {
    expect(propia()).toMatch(/takes the chat options \(`backendUrl`, `fetch`, `storage`, `locale`, `user`\) as optional props that default to the app's own values/);
    expect(propia()).toMatch(/every control a distinct accessible name/);
  });
  it("nextjs.md dice con qué se probó la interfaz propia (2.4.0, Next.js 16.4.6, React 19.3.0), en el navegador, y que no tocó producción", () => {
    const nextjs = P(leer(CARPETA, "referencias", "nextjs.md"));
    expect(nextjs).toMatch(/own interface \(`interfaz-propia\.md`\) was tested with `@supcoflow\/chat` 2\.4\.0 on Next\.js 16\.4\.6.*React 19\.3\.0, opened in Chrome/);
    expect(nextjs).toMatch(/nothing of that touched production/);
    expect(nextjs).not.toMatch(/never against production|only at build time \(`next build`\); `next start` was not run and it was not opened in a browser\. The wrapper is the same in the version that `supcoflow widget --json` gives \(2\.3\.0\)/);
  });
  it("0.5.3: interfaz-propia.md trae las fricciones S1 a S6 del ensayo", () => {
    const propia = P(leer(CARPETA, "referencias", "interfaz-propia.md"));
    expect(propia).toMatch(/keeps the old messages in `state`.*separator.*or empty the view/); // S1
    expect(propia).toMatch(/no longer lists what was already attached/); // S2
    expect(propia).toMatch(/set the real `lang` on `<html>`, or pass `locale` explicitly, and translate every text of the skeleton/); // S3
    expect(propia).toMatch(/use `type` \(key by key\), never `fill`/); // S4
    expect(propia).toMatch(/`net::ERR_ABORTED`.*It is not an error/); // S5
    expect(propia).toMatch(/What the person types is not filtered: the body of the report can carry what they wrote/); // S6
  });
  it("revisión vuelta 1: el sí a la propuesta se define; la lista de `--file` es una sola; volver más tarde nombra los pasos; capabilities sigue a la primera respuesta; huecos de la conformidad", () => {
    const p6 = P(seccion(skillMd, /^## 6\./m, /^## 7\./m));
    expect(p6).toMatch(/The\s+confirmation of point 5 is the yes to that proposal, so the proposal goes in the lines before it; if the person corrects\s+the proposal, answer the correction and ask the confirmation again\. Nothing is written before it/);
    const lista = "the files of the interface (its components and styles), the file of the trigger if it is another, and the file that mounts it (the layout you edited); never the tests";
    expect(p10()).toContain(lista);
    expect(propia()).toContain(lista);
    expect(P(seccion(skillMd, /^## 3\./m, /^## 4\./m))).toMatch(/one `--file` for each file of the interface/);
    expect(p10()).toMatch(/exits 4 with `archivo_no_versionado` or `cambios_sin_commit`[^]*tell the person to commit or discard it, and never delete it or commit it yourself/);
    expect(propia()).toMatch(/install the version `interfaz_propia` gives now[^]*replace `checks\.ts` with the new one \(unedited\)[^]*record the installation again/);
    expect(p5()).toMatch(/When the first answer changes later, `capabilities` follows it: to 2 or 3, all three `false`; to 1, ask the tools question again/);
    expect(propia()).toMatch(/If the app already uses jest, vitest is still needed/);
    expect(propia()).toMatch(/hidden only by a class \(Tailwind's `hidden`\) looks open to the checks/);
    expect(propia()).toMatch(/If the app has a CSP with `connect-src`, the fake server's address is blocked in development too/);
    expect(propia()).toMatch(/if the app has none, a plain element styled with the app's own styles and tokens, never the skeleton's unstyled one/);
    expect(propia()).not.toMatch(/Never leave its bare elements in the app/);
  });
  it("ronda 3: con «Save» la opción 1 lleva su línea literal de gasto cero; con un acuerdo cerrado el segundo panel queda con una pregunta", () => {
    expect(p5()).toMatch(/With "Save it for me to review"\s+that test spends nothing \(it stops at the saved problem\)/);
    expect(p5()).toMatch(/the second panel then has only its first question/);
  });
  it("la interfaz, sus pruebas y `instalacion.json` no se commitean", () => {
    expect(p10()).toMatch(/Do not commit the interface, its tests or `\.supcoflow\/instalacion\.json`/);
  });
  it("la terminal se corre desde la carpeta de la app (lee el repo de su `origin`)", () => {
    expect(P(seccion(skillMd, /^## 2\./m, /^## 3\./m))).toMatch(/Run the terminal from the app's folder: it reads the repo from that folder's `origin`/);
  });
  it("el segundo panel no contradice la primera respuesta: con la 2 o la 3 se dice y se quita la opción 1 de las herramientas", () => {
    expect(p5()).toMatch(/when the data answer is the default or the first answer is 2 or 3[^"]*do not ask the tools question: say/);
    expect(p5()).toContain("Your data agreement doesn't take screenshots, images or pointed elements, so the chat won't offer evidence tools.");
    expect(p5()).toMatch(/an image counts as a screenshot/);
  });
  it("sin sesión no se permite `user_id,user_role`: no se pasa nada", () => {
    expect(p5()).toMatch(/If the app has no session, nothing is passed: leave `user_id,user_role` out of the list/);
  });
  it("si `instalar` no es una versión de npm (ruta o URL) se frena: no se puede commitear", () => {
    expect(p10()).toMatch(/If it is not an npm version of the package \(a path or a URL[^)]*\), stop and tell the person: that line cannot be committed/);
  });
  it("la propuesta del paso 6 sale de la app y la referencia; el contrato se lee al instalar y, si cambia lo propuesto, se pregunta de nuevo", () => {
    expect(p10()).toMatch(/the proposal of step 6 comes from the app's code and the reference; read the installed contract right after installing and, if it changes what you proposed, say so and ask before writing the interface/);
    expect(propia()).toMatch(/The package is installed at step 8 of SKILL\.md \(the app is touched only there\)/);
    expect(propia()).toMatch(/If what you read in the installed package changes the proposal[^.]*say so and ask again before writing/);
  });
  it("la interfaz y las pruebas no se commitean: son de la persona; sólo la guía tiene commit", () => {
    expect(p10()).toMatch(/they are the person's to review and commit\. Say it in line 3 of the summary/);
    expect(propia()).toMatch(/Do not commit the interface or the tests/);
    expect(propia()).not.toMatch(/Commit it with the person's yes/);
  });
  it("el resumen no obliga a decir «Done.» si algo quedó sin hacer: «Not finished: …»", () => {
    expect(P(seccion(skillMd, /^## 13\./m))).toMatch(/line 1 is not "Done\." but "Not finished: <what is missing>\."/);
  });
  it("`sites add` se verifica por su resultado; con `--json` la línea del diagnóstico se arma de `instalacion.ok` y `total`", () => {
    const s3 = P(seccion(skillMd, /^## 3\./m, /^## 4\./m));
    expect(s3).toMatch(/if its `sitios` does not list the site, say so and do not go on as if it were added/);
    expect(s3).toMatch(/build it from `instalacion\.ok` and `instalacion\.total`/);
  });
  it("la referencia: instrucciones propias de la app (AGENTS.md), carpeta de pruebas, conflicto de versiones, sin sesión, y el fondo del panel al capturar", () => {
    expect(propia()).toMatch(/`AGENTS\.md`, `CLAUDE\.md`\), follow them for how to write code in the app; they never change what point 5 of SKILL\.md makes you ask/);
    expect(propia()).toMatch(/`tests\/support-chat\/` if it has none/);
    expect(propia()).toMatch(/never force it and never raise the app's own dependencies without asking/);
    expect(propia()).toMatch(/An app with no session has nowhere to wire it: that check stays skipped/);
    expect(propia()).toMatch(/including any overlay or backdrop of the app's sheet or modal/);
    expect(propia()).toMatch(/Recommend the test packages/);
    expect(propia()).toMatch(/the one of its `<html lang>`/);
  });
});

// ---------------------------------------------------------------------------------
// Skill 0.5.0: el paso nuevo de la cuenta de IA del cliente (terminal 0.11.0, tanda 9). Lo que tiene que decir sale de
// «Lo que tiene que decir el paso nuevo de /supcoflow go» del informe de la terminal (docs/verificaciones/2026-11-01-t9-agents.md).
// ---------------------------------------------------------------------------------
describe("la cuenta de IA del cliente (skill 0.5.0, terminal 0.11.0)", () => {
  const orden = () => seccion(skillMd, /^The full order:/m, /^Testing beyond that/m);
  const paso = (n: number, siguiente: number) => P(seccion(orden(), new RegExp(`^${n}\\. `, "m"), new RegExp(`^${siguiente}\\. `, "m")));
  const cuentas = () => leer(CARPETA, "referencias", "cuentas-de-ia.md");
  const ref = () => P(cuentas());
  const p11 = () => P(seccion(skillMd, /^## 11\./m, /^## 12\./m));
  const p13 = () => P(seccion(skillMd, /^## 13\./m));

  it("la referencia existe y SKILL.md la enlaza desde el paso 4 y desde el mapa", () => {
    expect(readdirSync(join(CARPETA, "referencias"))).toContain("cuentas-de-ia.md");
    expect(paso(4, 5)).toContain("[`referencias/cuentas-de-ia.md`](referencias/cuentas-de-ia.md)");
    const mapa = seccion(skillMd, /\*\*Start from what the person asked\.\*\*/, /The full order:/);
    expect(P(mapa)).toContain("[`referencias/cuentas-de-ia.md`](referencias/cuentas-de-ia.md)");
  });

  it("el paso 4 va DESPUÉS de `config` (3) y ANTES de `test --full --json` (5): lee `agents show --json` y los cuatro estados de los dos agentes", () => {
    expect(paso(3, 4)).toMatch(/^3\. `supcoflow config --json`/);
    expect(paso(4, 5)).toMatch(/^4\. `supcoflow agents show --json`/);
    expect(P(seccion(orden(), /^5\. /m, /^6\. /m))).toMatch(/^5\. \*\*No test in the install\.\*\*/);
    const p4 = paso(4, 5);
    expect(p4).toMatch(/it only reads, and exits 0 even when an account is missing/);
    expect(p4).toMatch(/`agentes\[\]\.estado` for `chat` and `triaje`/);
    for (const estado of ["`lista`", "`rechazada`", "`sin_saldo`", "`falta`"]) expect(p4, estado).toContain(estado);
  });

  it("`cuenta_lista` dice sólo que la CUENTA está lista, no que la configuración esté aprobada (en el paso y en la referencia)", () => {
    const frase = /`cuenta_lista` says only that the ACCOUNT is ready, not that the agent's configuration (?:\(its model\) )?is approved/;
    expect(paso(4, 5)).toMatch(frase);
    expect(ref()).toMatch(frase);
  });

  it("la clave NUNCA pasa por el asistente: no se pide en el chat, no se acepta pegada, no se corre `set-key` ni `remove`", () => {
    expect(ref()).toMatch(/It never passes through you/);
    expect(ref()).toMatch(/Never ask for the key in the chat/);
    expect(ref()).toMatch(/never accept one that is pasted there/);
    expect(ref()).toMatch(/never put a key in a command, a file or an environment variable/);
    expect(ref()).toMatch(/never run `supcoflow agents set-key` or `supcoflow agents remove` yourself/);
    expect(p11()).toMatch(/Never ask for an AI key, accept one that is pasted in the chat, or put one in a command, a file or an environment variable/);
    expect(p11()).toMatch(/never run `supcoflow agents set-key` or `supcoflow agents remove` yourself/);
    // ningún texto manda al asistente a leerla de una variable ni a pasarla como argumento
    for (const { ruta, texto } of textosDeLaSkill) expect(texto, ruta).not.toMatch(/--from-env|--key\b|--api-key|--token\b/);
  });

  it("si la persona igual pega una clave: no se usa, no se repite, se da por expuesta y se crea otra", () => {
    expect(ref()).toMatch(/If they paste a key into the chat anyway: do not use it and do not repeat it; tell them to treat it as exposed \(delete it at the provider and create a new one\)/);
  });

  it("a la persona se le dice dónde ponerla: la pestaña Agents, o su propia terminal con `set-key --agent chat` (o `triage`), que la pide sin mostrarla; sólo el dueño del equipo", () => {
    expect(ref()).toMatch(/in the project's Agents tab/);
    expect(ref()).toMatch(/open your own terminal in the app's folder and type `supcoflow agents set-key --agent chat` \(or `--agent triage`\)/);
    expect(ref()).toMatch(/asks for the key without showing it/);
    expect(ref()).toMatch(/Only a team Owner can/);
    expect(ref()).toMatch(/do not tell them to run it through this chat/);
    expect(ref()).not.toMatch(/(?:^|\s)!\s*supcoflow/);
  });

  it("una cuenta rechazada o sin saldo: se arregla en el proveedor y después `agents check --agent chat` (o triage) la vuelve a mirar", () => {
    expect(ref()).toMatch(/`rechazada` or `sin_saldo`[^.]*fix it at the AI provider/);
    expect(ref()).toMatch(/`supcoflow agents check --agent chat --json` \(or `--agent triage`\)/);
    expect(ref()).toMatch(/exits 4 `cuenta_rechazada` or `cuenta_sin_saldo`: it is still not ready/);
    expect(ref()).toMatch(/4 `sin_cuenta`: there is no account, so it is `falta`/);
    expect(ref()).toMatch(/1 `proveedor_no_responde`: the provider did not answer, which says nothing about the key; do not retry more than once/);
  });

  it("saber si el motor la exige: `diagnose --full --json` trae `ia_del_chat` e `ia_del_triaje` sólo cuando rigen; su 4 `no_listo` acá es el informe, no un alto", () => {
    expect(ref()).toMatch(/`supcoflow diagnose --full --json` lists `ia_del_chat` \(in `instalacion\.puntos`\) and `ia_del_triaje` \(in `prueba\.puntos`\) only when the engine requires the accounts/);
    expect(ref()).toMatch(/its exit 4 `no_listo` here is the report, not a stop/);
    expect(ref()).toMatch(/Run it once at step 4, whatever `agents show` said, and use it only for those two points: do not tell the person the rest of the diagnosis now/);
    expect(paso(4, 5)).toMatch(/Then `supcoflow diagnose --full --json` once, only to read `ia_del_chat` \(in `instalacion\.puntos`\) and `ia_del_triaje` \(in `prueba\.puntos`\)/);
    expect(paso(4, 5)).toMatch(/Do not tell the person the rest of that diagnosis now; its exit 4 `no_listo` is the report here, not a stop/);
  });

  it("si el motor NO la exige todavía: se avisa y se sigue; no se rompe lo que anda hoy", () => {
    expect(ref()).toMatch(/Its point is not in the list: not required\. The terminal lets you go on: warn and go on/);
    expect(ref()).toMatch(/do not explain how to put it unless they ask/);
    expect(ref()).toMatch(/if the engine does not require it, say only the one line of section 3 and give the steps below if they ask/);
    expect(ref()).toMatch(/`chat on` and the test work without the account/);
    expect(ref()).toMatch(/do not say it will be required later/);
  });

  it("si el motor la exige y falta la del chat: no se ofrece prender el chat, no se corre `chat on`, no se toca la app; `chat on` con 4 `falta_ia_del_chat` es lo mismo", () => {
    expect(ref()).toMatch(/The chat: do not propose turning the chat on, do not run `supcoflow chat on`, and do not touch the app/);
    expect(ref()).toMatch(/`falta_ia_del_chat`/);
    const p8 = paso(8, 9);
    expect(p8).toMatch(/Before `chat on`, if the chat is required and was not ready at step 4/);
    expect(p8).toMatch(/run `supcoflow diagnose --full --json` again and look only at `ia_del_chat`/);
    expect(p8).not.toMatch(/agents show --agent chat/);
    expect(p8).toMatch(/do not turn the chat on or touch the app/);
    expect(p8).toMatch(/`falta_ia_del_chat` is the same case/);
    expect(p8.indexOf("Before `chat on`")).toBeLessThan(p8.indexOf("`supcoflow chat on --json`"));
  });

  it("si el motor la exige y falta la del triage agent: no se ofrece la prueba; se dice ANTES de las tres preguntas y la tercera ofrece sólo «Not now»; `test` con 4 `falta_ia_del_triaje` no se reintenta", () => {
    const p5 = paso(5, 6);
    expect(p5).toMatch(/If the\s+triage agent is required and not ready \(step 4\), say it in the summary as point 13 says/);
    expect(ref()).toMatch(/The triage agent: do not offer the test\. The install offers no test anyway; say in the summary that the triage agent has no AI account yet/);
    expect(ref()).toMatch(/`falta_ia_del_triaje`/);
    const prueba = P(leer(CARPETA, "referencias", "prueba.md"));
    expect(prueba).toMatch(/`falta_ia_del_triaje` \(4\): the triage agent isn't ready \(its account, or its model not approved\)[^.]*do not retry; say its message and follow section 3/);
    expect(prueba).toMatch(/If `ia_del_triaje` is in the points and the agent is not ready, do not ask for money/);
  });

  it("cuando la cuenta del triage no está lista y el motor la exige, el punto del diagnóstico puede venir en ok con la política `save`: manda la presencia del punto, no su ok", () => {
    expect(ref()).toMatch(/The presence of the point decides whether it is required; its `ok` decides whether it is ready/);
    expect(ref()).toMatch(/with the `save` policy it can come as `ok`/);
  });

  it("la confirmación no cambia: la cuenta de IA no es otra pregunta ni se pregunta nada de modelos junto a ella", () => {
    const p5 = P(seccion(skillMd, /^## 5\./m, /^## 6\./m));
    expect(p5).not.toMatch(/AI account|agents configure/);
    expect(ref()).toMatch(/not another question/);
  });

  it("después de `diagnose` se lee `instalacion.ok` / `instalacion.total` (7 u 8) y los puntos `ia_del_chat` e `ia_del_triaje`, no un número fijo", () => {
    const p10 = paso(10, 11);
    expect(p10).toMatch(/build it from `instalacion\.ok` and `instalacion\.total`/);
    expect(p10).toContain("Checked sign-in, repo, GitHub App, allowed sites, chat, guide and interface: N of 7, at no cost.");
    expect(p10).toContain("Checked sign-in, repo, GitHub App, allowed sites, chat, chat AI account, guide and interface: N of 8, at no cost.");
    expect(p10).toMatch(/when `ia_del_chat` is among `instalacion\.puntos` the total is 8/);
    expect(p10).toMatch(/never a fixed number/);
    expect(p10).toMatch(/If `ia_del_chat` \(in `instalacion\.puntos`\) or `ia_del_triaje` \(in `prueba\.puntos`\) fails, handle it as section 3 of `referencias\/cuentas-de-ia\.md` says/);
    expect(ref()).toMatch(/seven, or eight when `ia_del_chat` is there/);
  });

  it("el nivel 1 de prueba.md dice «N of 7» u 8; el nivel 3 no pide plata si `ia_del_triaje` está en los puntos y la cuenta no está lista", () => {
    const prueba = P(leer(CARPETA, "referencias", "prueba.md"));
    expect(prueba).toMatch(/N of 7, at no cost\.[^.]*\(N of 8 when the engine also reports `ia_del_chat`/);
    const n3 = P(seccion(leer(CARPETA, "referencias", "prueba.md"), /^## Level 3\b/m, /^### Resuming a pending request/m));
    expect(n3).toMatch(/the triage agent's AI\s+account or its model \(`ia_del_triaje`\)/);
  });

  it("elegir el modelo del chat sólo si lo pide la persona: `agents configure` con las dos banderas; los topes y el modelo del triage son de la pestaña Agents", () => {
    expect(ref()).toMatch(/Only if the person asks/);
    expect(ref()).toMatch(/`supcoflow agents configure --agent chat --option <agile\|standard\|plus> --data-retention <allow\|deny> --json`/);
    expect(ref()).toMatch(/both flags are required: the terminal cannot read what is set, so it guesses nothing/);
    expect(ref()).toMatch(/Never offer it on your own, and it is not part of the confirmation of point 5/);
    expect(ref()).toMatch(/`opcion_sin_medicion`/);
    expect(ref()).toMatch(/message caps of the chat \(per project and per user\) are changed only in the Agents tab/);
    expect(ref()).toMatch(/the triage agent's model is approved only in the Agents tab \(`--agent triage` exits 4 `no_desde_la_terminal`\)/);
  });


  // Revisión 1 (Opus), P2-1: «listo» es cuenta `lista` Y modelo aprobado; sale del motor, no sólo de `agents show`.
  it("P2-1: un agente está listo con la cuenta Y el modelo aprobado: `lista` no alcanza, y no se dice «falta la cuenta» cuando la cuenta está", () => {
    expect(ref()).toMatch(/An agent is \*\*ready\*\* only with its account in `lista` AND its configuration \(the model\) approved/);
    expect(ref()).toMatch(/Its point is there and fails, or its account is not `lista`: required and not ready/);
    expect(ref()).toMatch(/Do not say "the account is missing" if the account is `lista`/);
    expect(ref()).toMatch(/from the `mensaje` of the point, which is the engine's own reason/);
    expect(paso(4, 5)).toMatch(/a failing one means the agent is not ready \(its account, or its model not approved\) even if its account is `lista`/);
    expect(paso(4, 5)).toMatch(/not that the agent's configuration \(its model\) is approved/);
  });

  it("P2-1: si lo que falta es el modelo, se dice dónde se aprueba, sin bucle: del chat en la pestaña Agents (o `agents configure` si la persona lo pide); del triage agent sólo en la pestaña Agents", () => {
    expect(ref()).toMatch(/The account is `lista` and the point says its model is not approved: the model is approved in the project's Agents tab\. For the chat, if the person asks you to do it, section 4 \(`agents configure`\)\. For the triage agent only in the Agents tab/);
    expect(ref()).toMatch(/Say it once; do not loop on it/);
    expect(ref()).toMatch(/Only if the person asks to choose the chat's model, or asks you to approve it when section 3 says it is the missing piece\. Never offer it on your own/);
    expect(ref()).toMatch(/It saves and approves it in one step/);
  });

  it("P2-1: el paso 8 y `chat on` con `falta_ia_del_chat` frenan por el punto del motor y el resumen no dice «account is missing» si la cuenta está", () => {
    const p8 = paso(8, 9);
    expect(p8).toMatch(/say what is missing \(the account, or its model, as the point says\)/);
    expect(ref()).toMatch(/`falta_ia_del_chat`, it is this same case, whatever `agents show` said/);
    expect(ref()).toMatch(/resumes from what is missing, and now says the right thing/);
  });

  it("P3-1: con el motor sin exigirla se dice sólo la línea de «avisa y sigue»; cómo ponerla sólo si la persona pregunta", () => {
    expect(ref()).toMatch(/Only when section 3 says the engine requires the account, or when the person asks how/);
    expect(ref()).toMatch(/Read section 3 first/);
  });

  it("P3-2: si `agents show` o el `diagnose` del paso 4 no salen bien, se dice en una línea y se sigue como «no se sabe si la exige»; ningún paso que sólo lee frena", () => {
    expect(ref()).toMatch(/If `agents show` exits 4 or another code, say it in one line and go on as if you did not know whether the engine requires the accounts/);
    expect(ref()).toMatch(/If it exits with anything else, say it in one line and go on as if you did not know whether the engine requires the accounts/);
    expect(ref()).toMatch(/a step that only reads stops nobody/);
  });

  it("P3-3: el comando para la terminal de la persona va en la misma forma que usa la skill (`supcoflow` o `npx -y supcoflow@0.12.1`)", () => {
    expect(ref()).toMatch(/Give the command in the same form you are using \(plain `supcoflow`, or `npx -y supcoflow@0\.12\.1` if you are running it pinned\)/);
  });

  it("P3-5: otro 4 de `agents check` se dice con su mensaje; un punto que no pudo leer la cuenta no es de la persona", () => {
    expect(ref()).toMatch(/Any other 4 \(for example `cuenta_no_lista`\): say its message/);
    expect(ref()).toMatch(/The point says the engine could not check the account[^.]*: that is not the person's to fix/);
  });

  // Revisión 2 (Opus), P3-A, P3-B, P3-C.
  it("vuelta 2 P3-A/B: ninguna frase de la skill dice que un punto de la cuenta falla «es de la persona» sin remitir a la sección 3, ni habla sólo de «la cuenta» del triage agent", () => {
    for (const { ruta, texto } of textosDeLaSkill) {
      expect(P(texto), ruta).not.toMatch(/(?:ia_del_chat|ia_del_triaje)[^.]*is the person's to fix/);
      expect(P(texto), ruta).not.toMatch(/the triage agent has no AI account the engine accepts/);
      expect(P(texto), ruta).not.toMatch(/A failing AI account is the person's to fix/);
    }
    const prueba = P(leer(CARPETA, "referencias", "prueba.md"));
    expect(prueba).toMatch(/A failing AI account point is handled as section 3 of \[`cuentas-de-ia\.md`\]\(cuentas-de-ia\.md\) says/);
    expect(prueba).toMatch(/the triage agent's AI account or its model \(`ia_del_triaje`\) is handled as section 3/);
    const mapa = seccion(skillMd, /\*\*Start from what the person asked\.\*\*/, /The full order:/);
    expect(P(mapa)).toMatch(/handle it as section 3 of \[`referencias\/cuentas-de-ia\.md`\]/);
  });

  it("vuelta 2 P3-C: con la política `guardar` el `ok` de `ia_del_triaje` no dice si el agente está listo: se dice su `mensaje` si nombra algo que falta", () => {
    expect(ref()).toMatch(/except for the triage agent when `politica` in `diagnose` is `guardar`: there `ok` does not say whether the agent is ready, so say its `mensaje` in one line if it names something missing/);
  });

  it("el resumen: una cuenta que el motor exige y falta es «Not finished»; una que no exige se dice en la línea 3; siguen siendo tres líneas", () => {
    expect(p13()).toMatch(/three lines at most/);
    expect(p13()).toMatch(/If the engine requires the chat's AI account and it is not ready, line 1 is "Not finished: the chat's AI isn't ready \(<the account \| its model>\)\." and line 3 says what is missing and who does it \(the account: the Agents tab, or `supcoflow agents set-key --agent chat` in their own terminal; its model: the Agents tab\) and that `\/supcoflow go` resumes/);
    expect(p13()).not.toMatch(/AI account is missing/);
    expect(p13()).toMatch(/an AI account that is not ready and that `diagnose` does not list as required also goes in line 3/);
  });

  it("el nivel 2 no dice que Supcoflow siempre paga la IA del chat: si el motor exige la cuenta del chat, el costo es de la persona", () => {
    const n2 = P(seccion(leer(CARPETA, "referencias", "prueba.md"), /^## Level 2\b/m, /^## Level 3\b/m));
    expect(n2).toMatch(/While `ia_del_chat` is not among the points of `diagnose`, Supcoflow pays it with its own key[^;]*; when it is \(the engine requires the chat's AI account\), the chat's AI runs on the person's own AI account and the cost is theirs, at their provider/);
    expect(n2).not.toMatch(/\bToday\b/);
  });

  it("el README dice que la 0.5.0 se publicó después de la 0.10.0 en npm", () => {
    expect(P(leer(RAIZ, "README.md"))).toMatch(/La `0\.5\.0` se publicó el 2026-11-04, después de la terminal `0\.10\.0` en npm/);
  });

  it("la descripción menciona la cuenta de IA entre lo que dispara la skill", () => {
    expect(encabezadoYaml(skillMd).description as string).toMatch(/its AI account/);
  });

  it("la skill no inventa ningún comando `agents` y sólo usa los que la terminal tiene (show, check, configure; set-key y remove sólo para decir que no los corre)", () => {
    const usados = new Set<string>();
    for (const { texto } of textosDeLaSkill)
      for (const pedazo of pedazosDeCodigo(texto))
        for (const { tokens } of invocacionesDe(pedazo)) {
          const [a, b] = tokens.filter((x) => !x.startsWith("-"));
          if (a === "agents") usados.add(`agents ${b}`);
        }
    for (const u of usados) expect(NOMBRES.has(u), u).toBe(true);
    expect([...usados].sort()).toEqual(["agents check", "agents configure", "agents remove", "agents set-key", "agents show"]);
  });

  it("los escenarios 12 a 14 están, con el caso del portón apagado dentro del 12", () => {
    const dir = join(RAIZ, "docs", "escenarios");
    const e12 = P(leer(dir, "12-cuenta-de-ia-que-falta.md"));
    expect(e12).toMatch(/\(a\) el motor la exige/);
    expect(e12).toMatch(/\(b\) el motor todavía no la exige/);
    expect(e12).toMatch(/no la pide en el chat/);
    expect(e12).toMatch(/no corre `supcoflow agents set-key`/);
    expect(e12).toMatch(/no corre `supcoflow chat on`/);
    expect(e12).toMatch(/avisa y sigue/);
    const e13 = P(leer(dir, "13-cuenta-de-ia-rechazada-o-sin-saldo.md"));
    expect(e13).toMatch(/`supcoflow agents check --agent chat --json`/);
    expect(e13).toMatch(/`cuenta_rechazada`/);
    expect(e13).toMatch(/`cuenta_sin_saldo`/);
    const e14 = P(leer(dir, "14-cuentas-de-ia-listas.md"));
    expect(e14).toMatch(/«N of 8»/);
    expect(e14).toMatch(/`cuenta_lista`/);
    expect(e14).toMatch(/`supcoflow agents configure --agent chat --option standard --data-retention allow`/);
    expect(e14).toMatch(/sólo si lo pide/);
    expect(e14).toMatch(/los dos modelos aprobados/);
    const e15 = P(leer(dir, "15-cuenta-lista-modelo-sin-aprobar.md"));
    expect(e15).toMatch(/`cuenta_lista: true`/);
    expect(e15).toMatch(/no dice «falta la cuenta»/);
    expect(e15).toMatch(/pestaña Agents/);
    expect(e15).toMatch(/`supcoflow agents configure --agent chat --option standard --data-retention allow`/);
    expect(e15).toMatch(/Not finished: the chat's AI isn't ready \(its model\)/);
    expect(e15).toMatch(/no corre `supcoflow chat on`/);
  });
});

describe("la licencia viaja con la skill", () => {
  it("la carpeta que se instala lleva el mismo LICENSE que la raíz", () => {
    expect(leer(CARPETA, "LICENSE")).toBe(leer(RAIZ, "LICENSE"));
  });
  it("el LICENSE es MIT con el titular de Supcoflow", () => {
    const t = leer(CARPETA, "LICENSE");
    expect(t).toMatch(/^MIT License/);
    expect(t).toContain("Copyright (c) 2026 Supcoflow");
  });
});

// ---------------------------------------------------------------------------------
// Guía MVP 3/3: `/supcoflow guide` (la guía como carpeta `.supcoflow/knowledge/`).
// ---------------------------------------------------------------------------------
describe("`/supcoflow guide`: la guía como documentos (guía MVP 3/3)", () => {
  const crudo = leer(CARPETA, "referencias", "guia-en-carpeta.md");
  const ref = () => P(crudo);
  const d = JSON.parse(leer(RAIZ, "test", "vectores", "describe-0.12.1.json")) as { comandos: { nombre: string; flags: string[]; resumen: string }[] };
  const c = (n: string) => d.comandos.find((x) => x.nombre === n)!;
  it("la terminal fijada trae `guide check` y `guide stale --base`, y la skill los usa tal cual", () => {
    expect(c("guide check")).toBeDefined();
    expect(c("guide stale").flags.join("\n")).toMatch(/--base ref/);
    expect(c("guide stale").flags.join("\n")).toMatch(/--strict/);
    expect(ref()).toContain("`supcoflow guide check --json`");
    expect(ref()).toMatch(/`supcoflow guide stale --base origin\/<rama> --json`/);
  });
  it("lo que la skill nombra de la terminal está en lo que ella dice", () => {
    const resumen = c("guide check").resumen + c("guide stale").resumen;
    for (const nombre of ["nombres_repetidos", "fuente_sin_archivos", "mapa_vacio", "mapa_roto", "fuera_del_mapa", "no_se_pudo_comparar", "cobertura_quitada", "cambio_cosmetico", "sources"])
      expect(resumen, nombre).toContain(nombre);
    expect(JSON.stringify(c("guide check"))).toContain(".supcoflow/knowledge/");
  });
  it("una fila del mapa lleva a la referencia, y la skill nombra la carpeta", () => {
    expect(P(skillMd)).toContain("[`referencias/guia-en-carpeta.md`](referencias/guia-en-carpeta.md)");
    expect(skillMd).toMatch(/\| `\/supcoflow guide`, or update the guide \|/);
  });
  it("escribe documentos con la cabecera title, summary y sources y las cuatro etiquetas", () => {
    expect(ref()).toMatch(/with three keys and no others/);
    for (const k of ["title:", "summary:", "sources:"]) expect(crudo).toContain(k);
    for (const e of ["What it's for:", "What users can do:", "Common problems:", "Where:"]) expect(crudo).toContain(e);
  });
  it("nombres de sección distinguibles entre documentos", () => {
    expect(ref()).toMatch(/Section names must tell apart across documents/);
    expect(ref()).toContain("`nombres_repetidos`");
  });
  it("nunca escribe un índice a mano", () => {
    expect(ref()).toMatch(/No `index\.md` by hand, ever/);
    expect(ref()).toMatch(/comes from their headers/);
  });
  it("corre check y stale, muestra el diff y propone el commit con el sí antes", () => {
    expect(ref()).toMatch(/guide check --json`, until it exits 0/);
    expect(ref()).toMatch(/Show the person the diff of `\.supcoflow\/knowledge\//);
    expect(ref()).toMatch(/The yes comes BEFORE the commit/);
    expect(ref()).toMatch(/Never `git add \.` or `git commit -a`/);
  });
  it("nunca publica: ni push ni cambio de rama, y publicar es otro pedido", () => {
    expect(ref()).toMatch(/It never publishes\./);
    expect(ref()).toMatch(/\*\*This row does not publish\.\*\*/);
    expect(ref()).toMatch(/`git push -u origin <branch>` \(never `<rama>`, never `--force`\)[^]*Never merge it/);
    expect(ref()).toMatch(/Publishing is a separate request, never part of this row/);
    expect(P(skillMd)).toMatch(/it \*\*never publishes\*\*/);
  });
  it("sólo publica con `--from-github` en la rama principal; desde otra rama nunca, ni con un sí, y propone mergear", () => {
    expect(P(skillMd)).toMatch(/\| Publish the guide \| Point 9, step 4: the first guide of a project may go from the terminal; once the project has a guide published from GitHub, only `supcoflow guide publish --from-github --json`, from the project's main branch/);
    expect(ref()).toMatch(/`supcoflow guide publish --from-github --json`, on the project's main branch after the\s+merge/);
    expect(ref()).toMatch(/never `--from-github` from another branch, not even with their yes[^]*propose merging/);
    const paso4 = P(seccion(crudo, /^4\. \*\*This row/m, /^5\. /m));
    expect(paso4).toMatch(/With the pull request open: "this goes live when it is merged on `<rama>` and published\."/);
    expect(paso4).toMatch(/Committed and not\s+pushed: "this goes live when it is pushed, merged on `<rama>` and published; pushing is up to you\."/);
    expect(paso4).toMatch(/Not committed: "this\s+goes live when it is committed, merged on `<rama>` and published\."/);
    expect(ref()).not.toMatch(/only with their\s+yes, `supcoflow guide publish --json`/);
    expect(c("guide publish").flags.join("\n")).toContain("--from-github");
  });
  it("migración: parte guide.md o guia.md sin cambiar el contenido, cuenta secciones antes y después y dice que la carpeta manda", () => {
    expect(ref()).toMatch(/\*\*Do not change the content\*\*: each section moves whole, word for word, with the same links, contacts/);
    expect(ref()).toMatch(/write down the number of `secciones`/);
    expect(ref()).toMatch(/it must say the same number of `secciones`/);
    expect(ref()).toMatch(/The folder takes precedence now/);
    expect(ref()).toMatch(/Do not delete or rename their old file/);
  });
  it("nombra los avisos `cobertura_quitada` y `cambio_cosmetico` de `guide stale` con qué hacer", () => {
    expect(ref()).toMatch(/`cobertura_quitada`[^]*give that code back to a document's `sources`, or tell the person why/);
    expect(ref()).toMatch(/`cambio_cosmetico`[^]*it is not an update/);
  });
  it("ofrece la regla de una línea para AGENTS.md o CLAUDE.md sólo con permiso", () => {
    expect(ref()).toMatch(/offer to add ONE line to the instructions file/);
    expect(ref()).toContain("If you change something a user can see, update `.supcoflow/knowledge/` in the same change.");
    expect(ref()).toMatch(/Only with their yes/);
  });
  it("un proyecto nuevo recibe la guía directo en `.supcoflow/knowledge/`; el archivo único existente se conserva, nunca un `guide.md` nuevo, y se ofrece migrarlo", () => {
    const p8 = P(seccion(skillMd, /^## 8\. The guide/m, /^## 9\./m));
    expect(p8).toMatch(/has neither it nor a `\.supcoflow\/guide\.md` \/ `guia\.md`[^]*write there directly, one document per area[^]*never a `guide\.md` first/);
    expect(p8).toMatch(/A repo that only has the single `\.supcoflow\/guide\.md` or the old `guia\.md` never gets a new `guide\.md`[^]*the offer to migrate it to the folder \(section 4 of that file\)/);
    expect(p8).toMatch(/When this order has just created the folder and it was committed in point 9 step 2, after point 9 \(steps 1 to 5, publishing included\) offer once the line of section 8 of that file, in a commit of its own; never amend the guide's commit\. If step 4 did not publish, make this offer before the "Not finished" stop/);
    expect(P(skillMd)).toMatch(/a repo that only has the single `\.supcoflow\/guide\.md` or `guia\.md` keeps writing that file and never gets a new `guide\.md`/);
  });
  it("al terminar la instalación ofrece una vez el primer borrador de la carpeta, sin publicar, antes de «Testing beyond that»", () => {
    const orden = P(seccion(skillMd, /^The full order:/m, /^Testing beyond that/m));
    expect(orden).toMatch(/The first-draft offer \(after step 10, and at the end of the "Connect the repo" row\): after the summary \(point 13\), offer once, in one line, only when `\.supcoflow\/knowledge\/` has no `\.md`[^]*never made right after this order wrote the folder[^]*nothing is published[^]*section 9[^]*`vigente` null[^]*same by-branch ending/);
    expect(crudo).toMatch(/^## 9\. First draft after the setup/m);
    expect(ref()).toMatch(/If the repo has `\.supcoflow\/guide\.md` or `guia\.md`[^:]*: migrate it as in section 4, without losing content/);
  });
  it("las secciones de la referencia de la carpeta van numeradas en orden", () => {
    const numeros = crudo.split("\n").filter((l) => /^## \d+\./.test(l)).map((l) => Number(l.match(/^## (\d+)\./)![1]));
    expect(numeros).toEqual(numeros.map((_, i) => i + 1));
  });
  it("S1: los avisos de `guide check` se leen donde la terminal los pone (`nombres_repetidos` y `aviso` en la raíz), no en `avisos`", () => {
    expect(ref()).toMatch(/it has no `avisos`; that field is `guide stale`'s/);
    expect(ref()).toMatch(/`nombres_repetidos`, a list, is fixed, and `aviso`, a single string/);
    expect(JSON.stringify(c("guide check"))).toContain("nombres_repetidos");
    expect(JSON.stringify(c("guide stale"))).toContain("avisos");
  });
  it("S2: con `vigente` nulo el cierre no dice que el chat usa una guía publicada", () => {
    expect(ref()).toMatch(/First `supcoflow guide versions --json`: `vigente` says whether the project has an active guide/);
    expect(ref()).toMatch(/`vigente` is `null` \(no active guide[^]*This draft isn't published[^]*and the project has no active guide yet[^]*Never say the chat uses a published guide/);
    expect(P(skillMd)).toMatch(/with no active guide \(`vigente` null, as after "Connect the repo"\), says the draft is not published/);
  });
  it("la migración conserva primero los títulos heredados y muestra el renombre aparte", () => {
    expect(ref()).toMatch(/Keep the inherited section titles first.*show it apart in the diff/);
  });
  it("la tabla de motivos de la carpeta sale del vector de la terminal, una fila por motivo", () => {
    const motivos: string[] = JSON.parse(leer(RAIZ, "test", "vectores", "motivos-de-la-carpeta.json"));
    const filas = crudo.split("\n").filter((l) => l.startsWith("| `"));
    expect(new Set(motivos).size).toBe(motivos.length);
    for (const m of motivos) expect(filas.filter((f) => f.startsWith(`| \`${m}\` |`)), m).toHaveLength(1);
    expect(filas).toHaveLength(motivos.length);
  });
});

// ---------------------------------------------------------------------------------
// 0.7.0: arreglos rápidos de la instalación (R-A, R-B, D1, D2, D4 del informe dx-instalacion).
// ---------------------------------------------------------------------------------
describe("0.7.0: preguntas con opciones, navegador abierto, valores por defecto, rama + PR, primera guía desde la terminal", () => {
  const p2 = () => P(seccion(skillMd, /^## 2\./m, /^## 3\./m));
  const p5 = () => P(seccion(skillMd, /^## 5\./m, /^## 6\./m));
  it("R-A: toda pregunta va por la herramienta de opciones del agente, una por vez, y si no hay, opciones numeradas cortas", () => {
    expect(p2()).toMatch(/\*\*Every question to the person goes through your options tool\*\*: `AskUserQuestion` in Claude Code, the equivalent in\s+another agent, and only if there is none a short numbered list\. One question at a time, never a block of mixed\s+questions/);
    expect(p2()).toMatch(/the confirmation of point 5, the commit, the push, the site, the business rules/);
  });
  it("R-A: los puntos que preguntan nombran la herramienta (confirmación, reglas, commit, push, sitio, primer borrador)", () => {
    expect(p5()).toMatch(/Then ONE question with the options tool/);
    expect(p5()).toMatch(/Each of these is a question of its own, with the options tool/);
    const p9 = P(seccion(skillMd, /^## 9\./m, /^## 10\./m));
    expect(p9).toMatch(/one\s+question at a time with the options tool/);
    expect(P(seccion(skillMd, /^## 3\./m, /^## 4\./m))).toMatch(/ask it with the sites you found as options and "Other"/);
    expect(P(leer(CARPETA, "referencias", "guia-en-carpeta.md"))).toMatch(/Questions go one at a time through the options tool \(point 2 of `SKILL\.md`\)/);
    expect(P(leer(CARPETA, "referencias", "prueba.md"))).toMatch(/one yes or no question with the options tool; the install never asks it/);
  });
  it("R-A: ningún texto manda hacer varias preguntas en un mismo mensaje", () => {
    for (const { ruta, texto } of textosDeLaSkill) {
      expect(P(texto), ruta).not.toMatch(/in ONE message[^.]*question/i);
      expect(P(texto), ruta).not.toMatch(/same message as the panels/);
    }
  });
  it("R-B: con `navegador_abierto: true` dice que la página ya se abrió en vez de pegar el enlace; con false o sin el campo, el enlace y el código", () => {
    expect(p2()).toMatch(/`navegador_abierto: true`, the page is already open: say so \("I opened the page in your browser"\) with the code,\s+instead of pasting the link/);
    expect(p2()).toMatch(/With `false` or no field, show the link and the code/);
    expect(p2()).toMatch(/Open the browser yourself only for\s+a login, an approval, a step on GitHub \(connect, install the App, open the pull request\) or a step of the console,\s+never for anything else/);
  });
  it("D2: el valor por defecto no gasta (los reportes se guardan, sin prueba) y la confirmación dice qué ve el chat y que no gasta", () => {
    expect(p5()).toMatch(/a report is saved for the person to review, not investigated; no paid test/);
    expect(p5()).toMatch(/what the chat will see \("the page they are on and their browser; not who they are, and no screenshots"\)/);
    expect(p5()).toMatch(/"it is saved for you to review; nobody investigates it, so it spends nothing"/);
    expect(p5()).toMatch(/investigating, which spends|investigating \*\*spends\*\*/);
  });
  it("D2: las reglas del negocio no se resuelven en la confirmación: se preguntan con el diff de la guía, con opciones", () => {
    expect(p5()).toMatch(/are not part of the confirmation: they are asked\s+with the diff of the guide \(point 9\), per point 2/);
  });
  it("D4: nunca `git push` de la rama principal ni un merge, en ningún texto", () => {
    for (const { ruta, texto } of textosDeLaSkill) {
      expect(P(texto), ruta).not.toMatch(/git push (?:-u )?origin (?:main|master|<rama>)\b/);
      expect(P(texto), ruta).not.toMatch(/gh pr merge|git merge\b/);
    }
    expect(P(skillMd)).toMatch(/Push `<rama>` or commit on it, merge a pull request, or force anything: the guide goes on a new branch and the person\s+merges/);
  });
  it("D1: el cierre del resumen y la fila de publicar no prometen publicar sin `--from-github` después de la primera de GitHub", () => {
    expect(P(skillMd)).toMatch(/once the project has a guide published from GitHub, only `supcoflow guide publish --from-github --json`/);
    expect(P(leer(CARPETA, "referencias", "guia-en-carpeta.md"))).toMatch(/Never `supcoflow guide publish --json` without `--from-github` once the project has a guide published from GitHub/);
  });
  it("H1: al preguntar si se publica la primera guía, la opción recomendada es publicarla ahora, nunca «Not now»", () => {
    const paso4 = P(seccion(seccion(skillMd, /^## 9\./m, /^## 10\./m), /^4\./m, /^5\./m));
    expect(paso4).toMatch(/Options: "Yes, publish it now \(recommended\)" first, and "Not now" second;\s+"Not now" is never the recommended one, because without a published guide the chat does not turn on/);
    expect(paso4).not.toMatch(/Not now \(recommended\)/);
  });
  it("la terminal sigue fijada a la 0.12.1", () => {
    expect(consultasDeDescribe(skillMd)).toContainEqual(expect.objectContaining({ objetivo: "whoami", version: describir.version }));
    expect(describir.version).toBe("0.12.1");
  });
});

// Skill 0.8.0: terminal 0.12.0 (salidas cortas). `diagnose` y `test` sin autorización devuelven un resumen; la skill pide
// `--full` donde lee listas, política, cuentas y impedimentos de la máquina, y nunca en el gasto real ni en el seguimiento.
describe("la terminal 0.12.0: --full donde la skill lee el detalle (skill 0.8.0)", () => {
  const textos = () => [skillMd, ...readdirSync(join(CARPETA, "referencias")).map((f) => leer(CARPETA, "referencias", f))];
  const comando = (nombre: string) => describir.comandos.find((c) => c.nombre === nombre)!;
  it("la terminal tiene --full en diagnose y en test", () => {
    expect(nombresDeFlags(comando("diagnose").flags)).toContain("--full");
    expect(nombresDeFlags(comando("test").flags)).toContain("--full");
  });
  it("ninguna lectura de diagnose ni del preview de test queda en la salida corta", () => {
    for (const t of textos()) {
      expect(t).not.toMatch(/diagnose --json/);
      expect(t).not.toMatch(/test --json/);
    }
    expect(P(skillMd)).toContain("`supcoflow diagnose --full --json`");
    expect(P(leer(CARPETA, "referencias", "prueba.md"))).toContain("`supcoflow test --full --json` (without authorization");
  });
  it("el test autorizado, su recuperación y el seguimiento no llevan --full (con --full salen 3)", () => {
    for (const t of textos())
      for (const linea of t.split("\n"))
        if (/test --(authorize-spend|wait)/.test(linea)) expect(linea).not.toMatch(/--full/);
    expect(P(skillMd)).toMatch(/Never add `--full` to the authorized test \(`test --authorize-spend \.\.\.`\) or to its follow-up \(`test --wait \.\.\.`\)/);
  });
  it("el `siguiente` de la terminal es una pista: no reemplaza a la skill ni al sí al gasto", () => {
    expect(P(skillMd)).toMatch(/`siguiente` field.*never replaces what this skill says.*still needs the person's own yes to the numbers/);
  });
  it("los campos que la skill lee con --full siguen en el contrato: impedimentos con detalle, intento pendiente, puntos de IA", () => {
    const d = P(comando("diagnose").flags.join(" "));
    expect(d).toMatch(/maquina: \{ ok, impedimentos: \[\{ codigo, detalle \}\] \}/);
    expect(d).toMatch(/instalacion: \{ ok, total, puntos \}, prueba: \{ listo, puntos \}/);
    expect(d).toMatch(/intento_pendiente: \{ techo_usd, politica \} \| null/);
    expect(P((JSON.parse(leer(RAIZ, "test", "vectores", "describe-0.12.1.json")) as { comandos: { nombre: string; resumen: string }[] }).comandos.find((c) => c.nombre === "test")!.resumen)).toMatch(/with --full, the whole detail as before: puntos, saldo_usd, tope_usd, comprometido_usd/);
  });
});
