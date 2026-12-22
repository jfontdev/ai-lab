# Benchmarks locales de Ollama

Ejecutor independiente del backend de AI Lab, escrito en Python 3 con biblioteca estándar. Destinado al equipo GEEKOM A9 Max y sus modelos ya instalados. El motor de inferencia se usa mediante su API HTTP local.

## Ejecutar

Desde la raíz del repositorio, durante un intervalo sin otras inferencias, comprobar el estado de Ollama y la memoria del equipo.

```bash
ollama ps
free -h
sensors
python3 -m unittest discover -s benchmarks -v
```

Una campaña corta de tres longitudes aproximadas de entrada, salida de hasta 128 tokens, una ejecución por combinación y cinco casos de calidad por modelo:

```bash
python3 benchmarks/run.py \
  --models gemma4:e2b gemma4:e4b gemma4:26b \
  --targets 128 512 2048 --limits 128 --repeats 1 --context 4096
```

Para obtener medianas y dispersión con tres repeticiones por longitud y límite de generación, usar el mismo equipo y runtime, en un periodo sin otras inferencias:

```bash
python3 benchmarks/run.py \
  --models gemma4:e2b gemma4:e4b gemma4:26b \
  --targets 128 512 2048 --limits 128 256 --repeats 3 --context 4096
```

Los ensayos largos con 26B pueden tardar varios minutos. Todas las peticiones están acotadas por `--timeout` (240 s por defecto). Consultar `python3 benchmarks/run.py --help` para ajustar un ensayo, elegir un solo modelo instalado, omitir calidad (`--skip-quality`) o indicar una carpeta de salida nueva (`--output`). El ejecutor utiliza únicamente Ollama en loopback.

## Protocolo

Cada modelo se mide de principio a fin antes de pasar al siguiente. Todas las solicitudes usan temperatura 0, semilla 42, contexto fijo por campaña y, si el modelo declara capacidad de razonamiento, `think: false`.

| Caso | Descripción |
|---|---|
| `cold` | Primer prompt corto con `/api/ps` vacío. Runner sin cargar, caché de disco del SO en condiciones normales. |
| `warm-same-prompt` | Repetición literal del primer prompt, con el runner residente. Incluye efectos de caché del prompt si se producen. |
| `perf-128-*`, `perf-512-*`, `perf-2048-*` | Prompts sintéticos de longitud aproximada, con identificador variable al inicio para limitar reutilización de prefijos. Cada combinación de longitud y límite tiene sus repeticiones. El tokenizer real y la plantilla del modelo determinan la longitud final. |
| `quality` | Cinco casos versionados en `cases.json`: cálculo, extracción JSON, interpretación de código, respuesta RAG con fuente y abstención ante información ausente. El scoring exige texto exacto (ignorando espacios exteriores) o JSON de la estructura y tipos esperados. La interpretación de código se evalúa mediante su salida esperada, sin ejecutar código generado. |

El warmup se basa en la primera solicitud medida. Se solicita una retención de dos minutos durante las pruebas de cada modelo y liberación al terminar la última (`keep_alive: 0`). La herramienta verifica la identidad del único modelo residente antes de cada ensayo caliente y espera `/api/ps` vacío antes de empezar con otro. Si encuentra trabajo ajeno o falla un ensayo, detiene la campaña, conserva lo recogido y deja que expire el tiempo de residencia solicitado. Un bloqueo de archivo evita dos ejecuciones simultáneas del benchmark por la misma cuenta. Las pruebas deben ejecutarse cuando los demás clientes del servicio estén inactivos, ya que el resto de clientes de Ollama no participa en el bloqueo del ejecutor.

El margen de memoria inicial es de 2 GiB de RAM disponible y 2 GiB de VRAM dedicada por encima de los pesos de modelo según su tamaño de catálogo. Este filtro inicial es una estimación; el muestreo durante la petición controla la memoria disponible real, incluyendo la carga. El watchdog aborta su propia conexión si la RAM disponible baja de 1 GiB, queda menos de 2 GiB de VRAM dedicada, aumenta el swap en más de 256 MiB desde el inicio de la petición, CPU/GPU alcanza 90 °C o aparece otro modelo. Son umbrales de ensayo configurables y coherentes con el piloto, no ajustes persistentes del equipo. No se hacen pulls o eliminaciones de modelos, modificaciones de unidades, ni limpiezas de caché del SO.

## Datos generados

Por defecto se crea una nueva carpeta bajo `benchmarks/results/` (ignorada por Git), con timestamp UTC. Para conservar una campaña identificada y revisada usar una ruta nueva en `results/`, guardar los informes completos como evidencia y publicar un resumen compacto en `baselines/` cuando corresponda. Usar una ruta nueva impide sobrescribir datos de resultados anteriores.

Referencias medidas en el GEEKOM A9 Max con Ollama 0.20.5 y ROCm: [campaña corta (30 peticiones)](baselines/2026-12-21-quick/summary.csv) y [campaña repetida (75 peticiones)](baselines/2026-12-21-repeated/summary.csv). Consulta [el registro de progreso](../docs/PROGRESS.md) para el análisis y las limitaciones de comparación. La comparación de runtimes está disponible en [CSV consolidado](baselines/runtime-comparison.csv), junto al [índice de campañas](baselines/runtime-campaigns.csv) y el [archivo de evidencia](https://github.com/jfontdev/ai-lab/tree/acdee90ed5665e69e56ffde42c868d825b91c9bd/benchmarks/baselines). En campañas futuras, conservar los datos brutos como evidencia y publicar los resúmenes revisados.

- `metadata.json` — versiones, codificación del corpus, huellas SHA-256 del código y plantillas, modelo/digest/cuantización, opciones, sistema, muestras inicial y final, y estado de la campaña. Se registran únicamente variables de Ollama que afectan a GPU o scheduling. Las condiciones efectivas del resto de configuración y el offload por capas se verifican en el journal filtrado cuando se dispone de acceso.
- `requests.jsonl` — un registro por petición, payload sintético, duraciones y conteos terminales brutos en nanosegundos, TTFT (primer fragmento generado y primer contenido visible), latencia de headers y total con reloj monotónico, respuestas sintéticas, estado de residencia, agregados de recursos y puntuación de calidad cuando aplica. Los fallos se conservan; una campaña parcial devuelve código distinto de cero.
- `samples.jsonl` — muestras de RAM disponible, swap, VRAM/GTT, ocupación, frecuencia y potencia GPU y temperatura CPU/GPU si están disponibles, etiquetadas con `request_id` y tiempo transcurrido. Se toman aproximadamente cada 250 ms, con comprobación periódica del inventario de modelos residentes; los tiempos reales de muestreo quedan registrados.
- `summary.csv` — una fila por petición, adecuada para analizar la carga, los tokens/s, TTFT, memoria y calidad.
- `groups.json` — estadísticas por modelo/caso. Número de intentos y éxitos, mediana, mínimo, máximo y desviación estándar muestral si hay dos o más datos. Las estadísticas de rendimiento utilizan las peticiones exitosas; todos los fallos cuentan en los intentos.

La generación utiliza `eval_count * 1e9 / eval_duration`. Para prefill se utiliza el número de tokens sin caché (`prompt_eval_count - prompt_eval_cached_count`) si el runtime facilita ambos campos válidos, dividido por `prompt_eval_duration` en ns y multiplicado por 1e9. Si falta `prompt_eval_cached_count`, se conserva la tasa del recuento reportado y se etiqueta `reported-count-cache-unknown`. Un contador ausente o duración cero produce métrica nula. TTFT incluye carga, prefill, conexión y transporte; la tasa de generación solo incluye el intervalo que reporta Ollama para generar tokens. [API de generación](https://docs.ollama.com/api/generate).

Los picos muestreados de memoria RAM/VRAM, swap y temperatura corresponden al equipo completo, no a memoria exclusiva de una petición ni a lecturas continuas. RSS/PSS por proceso y ancho de banda real no se capturan todavía. La memoria y contexto que reporta `/api/ps` complementan los contadores de sysfs. En iGPU, la RAM física es compartida y VRAM/GTT son presupuestos del driver.

La puntuación de calidad es un indicador de cumplimiento en cinco casos pequeños y sintéticos, insuficiente para inferir la calidad general de un modelo. Los prompts de rendimiento favorecen respuestas largas hasta el límite; si un modelo termina antes, se conservan `eval_count` y `done_reason`. Para comparar velocidades, revisar que la longitud efectiva de entrada/salida y la política de caché sean comparables.

La comparación con llama.cpp Vulkan y ROCm reutiliza el corpus, los límites y la semántica de resultados. Se fijan los pesos GGUF, plantillas y opciones compatibles y se comprueba la aceleración efectiva. Los nuevos modelos necesitan una auditoría de formato y tokenizer antes de reutilizar esta comparación. El modo `--cold-warm-only --warm-repeats 3` mide una petición fría y tres calientes idénticas, sin cambiar el comportamiento predeterminado de una repetición caliente.

La preparación de binarios aislados y las primeras pruebas GPU están documentadas en [LLAMA_CPP.md](LLAMA_CPP.md).
