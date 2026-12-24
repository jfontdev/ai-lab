# AI Lab · Roadmap hacia una plataforma de inferencia local

Fecha de inicio 2026-12-21 (UTC). Punto de partida funcional AI Lab 0.2.0, Ansible 0.2.1. El estado observado y las pruebas preliminares están en [PROGRESS.md](PROGRESS.md). Los hitos de versión siguientes son una propuesta de planificación y se ajustarán con evidencia.

## Objetivo y criterios

Sostener inferencia local útil en la Radeon 890M con los 32 GB existentes, manteniendo OpenWebUI, Ollama, Qdrant y el backend disponibles. Medir velocidad de generación, prefill, TTFT, memoria, temperatura y calidad antes de elegir runtime o modelo. Priorizar estabilidad y margen de memoria sobre un pico aislado de tokens/s.

## Fase 0 · Auditoría y referencia inicial (esta sesión)

- [x] Inventariar hardware, memoria, GPU, drivers, software, servicios y repositorio.
- [x] Contrastar configuración desplegada con Ansible y revisar el backend estáticamente.
- [x] Investigar disponibilidad de modelos recientes y presupuesto de memoria antes de descargar.
- [x] Registrar una prueba piloto de la generación con la instalación existente y sus limitaciones.
- [x] Dejar instrucciones, progreso y plan en una rama de documentación.

**Salida:** estado reproducible del equipo, lista de discrepancias y línea base piloto. Los resultados detallados se registran en PROGRESS.md.

## Fase 1 · Benchmarks reproducibles (0.3.0, primera entrega)

Rama sugerida `feat/inference-benchmarks`. Construir un ejecutor independiente del backend de producción, con resultados JSON/JSONL y una tabla derivada. Comenzar por los Gemma instalados sobre ROCm y repetir el piloto, sin cambios de configuración global.

**Completada 2026-12-21:** [ejecutor y corpus](../benchmarks/README.md) disponibles, diez tests del cliente HTTP simulados y campañas de referencia de 30/30 y 75/75 peticiones en los tres Gemma. La última campaña contiene tres repeticiones por cada combinación de longitud de prompt y límite 128/256, 3983 muestras y estadísticas de dispersión. Consultar [PROGRESS.md](PROGRESS.md) para las conclusiones y datos brutos. Se amplían la calidad y el control explícito de caché durante las siguientes evaluaciones, ya que el runtime actual no informa del contador de tokens recuperados de caché.

| Dimensión | Protocolo propuesto |
|---|---|
| Identidad | Fecha, hardware, kernel, Mesa, runtime/commit, dispositivo, digest/sha256 de pesos, formato, cuantización, plantilla y configuración efectiva |
| Carga | Una ejecución con runner descargado y caché del SO en su estado normal, luego 3–5 repeticiones calientes. Registrar `load_duration`, contexto y si hubo cache hit. No vaciar la page cache del sistema. |
| Prefill | Prompts de aproximadamente 128, 512 y 2048 tokens, contados por cada tokenizer. Separar prompt tokens procesados de tokens recuperados de caché y registrar ambos cuando estén disponibles. |
| Generación | 128 y 256 tokens máximos, semilla y sampling fijos; separar modo de razonamiento y contenido visible. Registrar finalización anticipada. |
| TTFT | Reloj monotónico del cliente desde el envío hasta el primer fragmento generado no vacío. Medir también el primer contenido visible, latencia HTTP, total y caso frío/caliente. |
| Memoria | `MemAvailable`, swap, RSS/PSS si accesible, VRAM/GTT y memoria reportada por runtime. Muestreo consistente de picos; evitar sumar VRAM y RAM como si fueran bancos físicos independientes. |
| Térmicas y energía | Temperatura CPU/GPU, ocupación y frecuencia cuando disponible, potencia reportada y carga de fondo. Verificar estabilidad entre ejecuciones sostenidas. |
| Calidad | Conjunto pequeño versionado de preguntas en español e inglés, extracción JSON con esquema, lógica, código con tests y RAG con pasajes y respuesta de referencia. Puntuar exactitud, cumplimiento, alucinaciones y coste en tokens/tiempo; mismo criterio y límites por modelo. |

Calcular generación `eval_count * 1e9 / eval_duration` y prefill con tokens realmente evaluados y `prompt_eval_duration`. Duraciones en ns de Ollama. Guardar campos brutos y distinguir métricas de runtime y del cliente. Reportar mediana, dispersión y extremos con el número de repeticiones; cuantiles de cola requieren una muestra suficiente. Registrar condiciones de aborto y ejecuciones fallidas.

Antes de cada ejecución, consultar el estado de los servicios, memoria y `/api/ps`. Mantener una sola solicitud local pesada en curso y verificar que el runner del benchmark salió antes de cambiar modelo/runtime. Aplicar `keep_alive` por solicitud, sin expulsar sesiones ajenas. Establecer margen de RAM y GPU según el piloto, con interrupción de la prueba si crece swap significativamente, aparece presión de memoria o se alcanzan límites térmicos del equipo. Las pruebas deben utilizar prompts sintéticos y evitar registrar conversaciones reales.

**Salida:** reproducir las métricas por comando documentado, guardar resultados identificados y obtener referencias estables sin afectar al servicio. [API de generación de Ollama](https://docs.ollama.com/api/generate).

## Fase 2 · Comparación de runtimes y modelos

**Avance 2026-12-21:** binarios aislados de llama.cpp build 13548 del mismo commit, Vulkan y ROCm activos en Radeon 890M y microbenchmarks Llama 3 y los tres Gemma text-only verificados. Comparación HTTP inicial de los tres runtimes y modelos mediante corpus literal, contexto 4096 y mediciones de TTFT. La diferencia de tokenización entre Ollama y llama.cpp está reproducida, con recuentos coincidentes en textos sintéticos simples y discrepantes en otros. Siguiente incremento, investigación del tokenizer, control explícito de cache, repeticiones y verificación de calidad/plantillas antes de elegir runtime. Ver [LLAMA_CPP.md](../benchmarks/LLAMA_CPP.md) y [PROGRESS.md](PROGRESS.md).

**Avance 2026-12-22:** identificada la discrepancia de tokenizer Gemma 4 y verificada la corrección en una copia E2B mediante los 29 vectores de referencia de Ollama y la integridad de los 601 tensores. Añadidos el envío de IDs explícitos y el modo de calidad con plantilla de chat de una intervención. Completadas 15 peticiones HTTP de rendimiento con conteos iguales en los tres runtimes y 15 peticiones de chat con respuestas idénticas (1/5 de calidad estricta por runtime). Pendientes repeticiones y extender la validación a E4B/26B antes de elegir runtime.

**Cierre de la rama de benchmarks (2026-12-22):** completada la validación del tokenizer de E2B/E4B/26B (29/29 referencias por modelo), derivación con integridad verificada, comparación de tres runtimes con tres repeticiones calientes por condición y calidad de chat, incluido el filtrado de canales de pensamiento de 26B. Se ha probado contexto 4K/8K en E2B con carga efectiva fija y control explícito de cache en llama-server. El candidato experimental para texto interactivo es llama.cpp/Vulkan; se conserva Ollama ROCm operativo por estabilidad e integración actual. Las cargas 26B/Vulkan requieren vigilancia de swap; las dos pruebas que superaron el límite se recuperaron mediante reintentos. Ver resultados y decisión en [PROGRESS.md](PROGRESS.md). La rama de integración `feat/llama-cpp-benchmarks-review` queda lista para merge con los resúmenes compactos; `feat/llama-cpp-benchmarks` conserva la evidencia completa. Siguiente incremento de implementación, fase 3. La evaluación de Ollama Vulkan aislado, modelos nuevos y optimizaciones adicionales se realizará como campaña independiente.

Ramas sugeridas `feat/llama-cpp-benchmarks` y `experiment/model-evaluation`. Evaluar cuatro combinaciones con el mismo GGUF cuando sea técnicamente posible.

| Runtime | Backend | Estado inicial y prueba |
|---|---|---|
| Ollama 0.20.5 | ROCm | Operativo en la instalación actual. Referencia primaria. |
| Ollama de prueba | Vulkan | Biblioteca incluida, `OLLAMA_VULKAN` desactivado actualmente. Validar en una instancia aislada y con una versión que soporte el modelo probado. |
| llama.cpp | Vulkan | Construir una versión fijada con `-DGGML_VULKAN=ON`; comprobar RADV, permisos y `--list-devices`. |
| llama.cpp | HIP/ROCm | Construir la misma revisión con `-DGGML_HIP=ON` y objetivo `gfx1150` compatible con el SDK elegido; comprobar offload real. |

La instalación de dependencias, cambios de grupos o del entorno GPU que exijan privilegios se planificará y aprobará antes de ejecutarlos. Se comprobarán primero el SDK y la matriz de AMD para Ubuntu/kernel efectivos. Mantener los binarios y cachés de experimentos en directorios separados, utilizar un puerto loopback libre para `llama-server` o una instancia de Ollama aislada, y evitar duplicar pesos si puede usarse una referencia de lectura a un GGUF existente con permisos adecuados. Identificar también adaptadores de visión y plantillas para poder igualar la carga. [Guía de compilación de llama.cpp](https://github.com/ggml-org/llama.cpp/blob/master/docs/build.md), [matriz ROCm Ryzen](https://rocm.docs.amd.com/projects/radeon-ryzen/en/latest/docs/compatibility/compatibilityryz/native_linux/native_linux_compatibility.html), [GPU en Ollama](https://docs.ollama.com/gpu).

Empezar con `llama-bench` para prefill/generación y una prueba HTTP de `llama-server` para TTFT y calidad (no equiparar el microbenchmark a una petición completa). Comparar idéntico contexto, batch/ubatch, offload, tipo de KV, sampler y razonamiento. Variar una dimensión cada vez: contexto 4K/8K/16K según memoria, flash attention, KV cuantizada si backend/modelo lo admite y offload. Conservar configuración anterior y datos.

### Orden de evaluación de modelos

Consultar el inventario de disponibilidad y fuentes en PROGRESS.md. Prioridad propuesta a partir del tamaño de los artefactos y la arquitectura, pendiente de inferencia real.

1. Gemma 4 E2B, E4B y 26B Q4_K_M como controles locales. Medir calidad y rendimiento de cada perfil.
2. MiniCPM5-15B-A2.5B Q4_K_M (9,12 GB de pesos), candidato con más margen inicial; evaluar también variante 2B si aporta valor para routing.
3. Inkling 2 Mini cuantizado y Muse Glimmer 1.5 INT4, de uno en uno. Verificar compatibilidad de cada arquitectura en una revisión fijada, comenzar con texto y contexto corto. Para Muse, medir después visión y draft model por separado si cabe. Para Inkling, tener en cuenta el coste de sus capas repetidas.
4. Qwen4-35B-A3B al final. El tag Q4 publicado ocupa 37 GB y los parámetros adicionales de embeddings hacen que su huella sea mayor de lo que su nombre sugiere. Evaluar solo una cuantización y esquema de memoria que dejen margen medido para el SO y buffers; si no cabe, registrar el resultado como no viable sin intentar sobrecargar la máquina. Mantener los Q8 locales existentes y posponerlos por presupuesto de memoria.

**Salida:** tabla medida de las combinaciones viables, resultados de calidad, fallos y trade-offs. Elegir runtime y perfiles en función de la evidencia local; los resultados de terceros solo sirven de contexto.

## Fase 3 · Backend fiable (0.3.x)

**Avance 2026-12-22:** backend de streaming implementado y validado con 23 pruebas automatizadas, smoke E2B en puerto 13000 con métricas terminales exactas y cancelación real con liberación del modelo. Usa módulos ES nativos de Node.js 26. Incluye admisión por inventario, memoria y residencia, cola acotada, selección de modelo mediante `OLLAMA_MODEL` y modo SSE JSON optativo. Ver [contrato y configuración](BACKEND.md) y [PROGRESS.md](PROGRESS.md). Pendiente revisión/merge y despliegue acordado.

Rama sugerida `fix/backend-streaming`. Se puede desarrollar y probar con un upstream simulado mientras se completa una campaña de benchmarks. Mantener JS inicialmente para acotar el cambio y minimizar regresiones.

- Parser NDJSON incremental con `TextDecoder` en streaming, buffer de registros incompletos, flush final, tratamiento de JSON inválido y errores en el stream. Comprobar status HTTP y cuerpo antes de enviar headers SSE.
- SSE válido, datos estructurados y eventos delimitados por `\n\n`; definir formato de contenido, métrica y finalización, respetando los consumidores de `/chat`. Tratar saltos de línea y caracteres multibyte, desconexiones prematuras y backpressure (`res.write()`/`drain`). Terminar la respuesta una sola vez.
- Sustituir `model: 'llama3'` por selección validada y default `OLLAMA_MODEL` (Gemma E4B según política existente). Configurar URL, timeouts, límites de entrada y permitir solo modelos disponibles/autorizados.
- Emitir métricas reales de prefill/generación, carga, TTFT y tokens del registro terminal. Gestionar campos ausentes y duraciones nulas. No contar fragmentos NDJSON como tokens.
- Propagar la cancelación del cliente y los timeouts mediante `AbortController`, liberar reader y listeners y gestionar respuesta ya iniciada. Cola acotada/cancelable y admisión de modelos según memoria, con respuestas de saturación explícitas. Probar concurrencia mediante upstream ficticio antes de usar modelos reales.
- Tests con `node:test` u opción equivalente, upstream local simulado, fragmentación arbitraria incluido UTF-8 y varias líneas por chunk, SSE multilínea, upstream no-200, EOF incompleto, presión de escritura, errores, métrica y cancelación. Prueba de integración secuencial en puerto de ensayo.

**Salida:** `/health` y `/chat` compatibles, métricas verificadas frente a la API de Ollama, gestión de recursos y cancelación comprobadas. Desplegar solo tras revisar el resultado y acordar la ventana de impacto.

## Fase 4 · Ansible reproducible y seguridad (0.3.x)

**Fase 4 completada:** ensayo Ubuntu 24.04 VM y migración/rollback verificados; producción aplicada en release `6cdcdc7`, `ok=121 changed=33 failed=0` y segunda ejecución `ok=97 changed=0 failed=0`. HTTPS/token, firewall, identidad de datos y smoke E2B ROCm 100% GPU correctos. OpenWebUI confirmado por el propietario. Ver [PROGRESS.md](PROGRESS.md) y [DEPLOY.md](../ansible/DEPLOY.md). Próximo incremento: fase 5.

**Avance 4.3:** política LAN IPv4 acordada, backend HTTPS/token, Ollama/Qdrant loopback, firewall dedicado, credenciales systemd, aislamiento de servicios y SSH estricto. Node 26 pasa 29 pruebas, guardas de lectura y renderizado validados. Pendiente 4.4: CA/token reales, verificación privilegiada, backup/migración, convergencia y despliegue autorizado.

**Avance 4.2:** guardas de almacenamiento/red e imagen, política Ollama configurable, pulls por digest, warmup acotado y backend con huellas de dependencias y despliegue. Prueba aislada de dependencias con segunda ejecución sin cambios. Pendiente endurecimiento de seguridad y convergencia integral.

**Avance 4.1:** Node 26.15.1 verificado y pruebas backend 23/23 con ese runtime. Ansible fija versiones y artefactos de referencia. Pendiente reconciliación, seguridad, convergencia y despliegue.

Rama sugerida `feat/ansible-hardening`. Reconciliar la configuración efectiva inventariada en PROGRESS.md antes de aplicar tareas al host.

- Parametrizar y fijar versiones/digests de imágenes, Node.js, Ollama y colecciones; verificar procedencia y checksum para descargas; alinear runtime Node real con el documentado.
- Modelar explícitamente la red de OpenWebUI, su volumen nombrado existente y el bind mount de Qdrant. Mantener compatibilidad de datos, preparar copia verificable y recuperación antes de migrar almacenamiento.
- Para Ollama, parametrizar GPU/configuración con drop-ins, permisos de render/video, contexto, paralelismo, caché y warmup. Disparar handlers en el orden correcto (daemon-reload, reinicio si corresponde) y usar health checks reales. Deshabilitar warmup cuando la variable lo requiera y detectar errores HTTP en la precarga.
- Hacer `npm ci` condicionado a cambios reales de versión/lockfile y dependencias, detectar modelos por inventario/digest antes de pull, informar los fallos y evitar la recreación de contenedores por drift accidental. Validar dos ejecuciones consecutivas en entorno de ensayo.
- Acordar alcance de red antes de restringir listeners; inventariar clientes de LAN, OpenWebUI y firewall. Limitar Ollama, Qdrant y backend al ámbito necesario preservando rutas legítimas, añadir autenticación/API keys según servicio y política de despliegue. Extraer secretos a variables protegidas/Vault o archivos de entorno con permisos mínimos, usar `no_log` en tareas que los consuman. Gestionar la rotación con los efectos de sesión previstos.
- Activar comprobación de host keys SSH y gestionar entradas del alias sin sobrescribir configuración existente; revisar grupos privilegiados, permisos de directorios y hardening systemd de forma incremental. Completar `.gitignore` para el almacenamiento generado y entornos locales sin secretos.
- Usar `--syntax-check` local y remoto y pruebas de convergencia en entorno desechable. Preparar restauración de unidades, imágenes y configuración antes de reconciliar los servicios activos. Verificar endpoints y accesos legítimos después de cada despliegue autorizado.

**Salida:** playbook declarativo y predecible, sin reinicios espurios, sin secretos en Git ni salida de tareas y con datos persistentes protegidos. Registrar configuración efectiva y confirmar funcionamiento tras cada cambio.

## Fase 5 · Gateway TypeScript, compatibilidad OpenAI, routing y RAG (0.4.0+)

- [x] 5.1 — Migración a TypeScript estricto y compilación Ansible. Validación de tipos, 29 pruebas y sintaxis Ansible local/remota.
- [x] 5.2 — API OpenAI de texto, inventario de modelos, streaming y respuestas completas. 39 pruebas con los SDK oficiales y proveedor simulado, más smoke test real E2B. [Contrato y ejemplos](openai-api.md).
- [x] 5.3 — Registro declarativo y routing determinista, perfiles, admisión y alternativas anteriores al despacho. [Política y evidencia](model-routing.md).
- [x] 5.4 — Proveedor llama.cpp. Implementación, pruebas simuladas y secuencia real Vulkan/Ollama con liberación completa verificadas en 5.8. Unidad opcional deshabilitada hasta aprovisionar sus credenciales y artefactos. [Integración y configuración](llama-provider.md).
- [x] 5.5 — Visión local, herramientas, JSON estructurado y razonamiento. 72 pruebas y smoke real de las cuatro capacidades con E2B; restricción de compatibilidad de Ollama 0.20.5 documentada. [Contrato y límites](gateway-capabilities.md).
- [x] 5.6 — Embeddings e indexación documental. Dos candidatos medidos, endpoint, CLI, revisiones y alias Qdrant validados en instancia aislada; 82 pruebas. [Contrato y evidencia](rag-index.md).
- [x] 5.7 — RAG conversacional y citas. Recall@5 12/12, precisión de citas 3/3 y abstención 2/2 en corpus sintético, con 87 pruebas. [Contrato y evidencia](rag-chat.md).
- [x] 5.8 — Observabilidad, integración y despliegue. Release `29e2ff7` desplegado y verificado, backup de producción válido, segunda convergencia sin cambios y smoke GPU exitoso tras reintento. OpenWebUI confía en la CA; conexión administrativa y comprobación desde otro cliente físico LAN pendientes del propietario. [Contrato y evidencia](gateway-release.md).

Gateway 0.4 desplegado en 192.168.1.39:3000 con HTTPS/Bearer. Conservar backup y release anterior hasta aceptar la recuperación.


Ramas independientes para cada componente. Migrar gradualmente el backend estable a TypeScript con interfaces tipadas de proveedor, modelos, eventos y métricas. Construir y probar por separado antes de cambiar el servicio activo.

- Gateway con `GET /v1/models` y `POST /v1/chat/completions` (stream y no stream), errores, usage, IDs, finish reasons y cierre `[DONE]` compatibles con clientes OpenAI. Compatibilidad incremental con el contrato anterior de `/chat`, tests de SDK y cliente OpenWebUI.
- Registro de modelos con capacidades (texto, visión, herramientas, razonamiento), contexto válido, coste/memoria local y versiones. Router con límites de carga y política de elección configurable a partir de las pruebas, sin activar dos modelos pesados. Fallback explícito ante saturación o modelo no disponible.
- RAG sobre Qdrant: elegir embedding después de medir compatibilidad y footprint, fijar modelo/dimensión y colección versionada; chunking determinista, ingestión idempotente, búsqueda recuperable, referencias a fuentes y evaluación de recall/precisión y grounding. No indexar datos de usuarios sin consentimiento; procesar embeddings y generación según disponibilidad de memoria.
- Observabilidad mediante métricas de tiempo, tokens, cola, errores, cancelación, modelo y backend, sin prompts ni credenciales. Documentar fallos recuperables, rollback y operación.

**Salida:** clientes existentes funcionales, API interoperable, selección justificable de modelo y RAG verificable con corpus de evaluación local.

## 5.9 · Consolidación del gateway

Fase cerrada el 2026-12-23. Release 54c67e9 desplegado al cierre de esa fase con inferencia verificada al 100 % en GPU. El alcance comprende documentación de entrada, pruebas y CI, actualización y recuperación, catálogo, controllers, concurrencia, compatibilidad RAG, monitor de benchmarks y regresión. Consultar [PROGRESS.md](PROGRESS.md) para distinguir validaciones locales de despliegues.

## Fase 6 · Asistente personal y conocimiento local

Aprobada el 2026-12-23. Mantener el gateway como punto de entrada para inferencia y validar cada incremento de forma independiente antes de activarlo. Las credenciales y los documentos privados quedan fuera del repositorio.

**6.1 y 6.2 completadas el 2026-12-23.** OpenWebUI 0.14.3 conectado al gateway `6.2.1-fddd267`. Se verificaron en el navegador una respuesta con su fuente y una abstención sin citas. El siguiente paso es 6.3, indexación automática.

| Paso | Objetivo | Criterio de aceptación |
|---|---|---|
| 6.1 | [Integración de OpenWebUI](gateway-release.md#openwebui) | Ver los perfiles con prefijo, completar un chat real desde otro equipo de la LAN y correlacionar el routing y el HTTP 200 en el gateway. Mantener las conexiones anteriores. |
| 6.1.1 | [Actualizar OpenWebUI a 0.14.3](../ansible/README.md#actualización-de-openwebui-611) | Ensayar en VM, conservar 0.8.12 y su volumen, verificar migración, acceso y conexión al gateway. |
| 6.1.2 | [Contexto y herramientas](gateway-capabilities.md) | Usar 64K con los tres Gemma y validar las herramientas integradas de OpenWebUI. |
| 6.2 | [Biblioteca RAG inicial](rag-chat.md) | Resolver la abstención pendiente, publicar un corpus autorizado en v2 y validar respuestas, fuentes y preguntas sin evidencia desde OpenWebUI. |
| 6.3 | Indexación automática | Detectar altas, cambios y bajas, procesar sin interrumpir sesiones y poder recuperar la revisión anterior. |
| 6.4 | Herramientas locales | Probar consultas acotadas y de solo lectura sobre servicios, recursos, documentos y mediciones. Rechazar operaciones ajenas al catálogo. |
| 6.5 | Memoria personal | Guardar información con consentimiento explícito, separarla por usuario y permitir consulta, corrección y borrado. |
| 6.6 | Observabilidad visual | Comparar herramientas existentes con la telemetría disponible y visualizar latencia, rendimiento, recursos y errores sin contenido privado. |
