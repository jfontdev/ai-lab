# Pruebas aisladas de llama.cpp

La primera validación utiliza dos paquetes precompilados del **mismo commit upstream `18e1bd7e513971330432b4d0f5b217cf5237dbc1` (build 13548)**. El paquete ROCm ofrece las bibliotecas para `gfx1150` y está distribuido por Lemonade, cuya opción de builds por arquitectura se describe en la documentación de AMD. Los compiladores de los paquetes difieren (GNU 11.4.0 en Vulkan y Clang 24.0.0 en ROCm). Esta diferencia y las versiones de las bibliotecas forman parte de la identificación del experimento.

- [Release Vulkan upstream b13548](https://github.com/ggml-org/llama.cpp/releases/tag/b13548)
- [Release ROCm Lemonade b1413](https://github.com/lemonade-sdk/llamacpp-rocm/releases/tag/b1413)
- [Documentación AMD de llama.cpp con ROCm](https://rocm.docs.amd.com/projects/ai-ecosystem/en/latest/inference/llamacpp.html)

## Preparación rootless

El propietario autorizó y realizó `sudo usermod -aG render,video jordi` para el acceso a la GPU. Abrir una sesión nueva para conservar toda la pertenencia a grupos o usar `sg render -c 'comando'` en la sesión existente (como se hizo en las pruebas). Verificar `id`, lectura/escritura efectiva de `/dev/dri/renderD128` y `/dev/kfd`. No se instalaron SDKs, drivers ni librerías globales.

Desde la terminal del equipo, descargar los paquetes fijados a un directorio dedicado y verificar los hashes antes de extraerlos.

```bash
runtime=/tmp/ai-lab-llama-runtime-18e1bd7
mkdir -p "$runtime"
curl -fL https://github.com/ggml-org/llama.cpp/releases/download/b13548/llama-b13548-bin-ubuntu-vulkan-x64.tar.gz -o "$runtime/vulkan.tar.gz"
curl -fL https://github.com/lemonade-sdk/llamacpp-rocm/releases/download/b1413/llama-b1413-ubuntu-rocm-gfx1150-x64.zip -o "$runtime/rocm.zip"
cd "$runtime"
printf '%s\n' \
  '3b18f255cdf52723d85e21328016edaa9ac787f3611d6c5f04588c82a3f498cb  vulkan.tar.gz' \
  'bc286e966b5812878c7ed1128b9fce1f40b2ca4a55c02d5f3ccb4cf43f9f72a3  rocm.zip' | sha256sum -c -
```

Si ambas verificaciones son correctas, extraer los paquetes en directorios nuevos del mismo runtime:

```bash
mkdir "$runtime/vulkan" "$runtime/rocm"
tar -xzf "$runtime/vulkan.tar.gz" -C "$runtime/vulkan"
unzip -q "$runtime/rocm.zip" -d "$runtime/rocm"
LD_LIBRARY_PATH="$runtime/vulkan/llama-b13548" "$runtime/vulkan/llama-b13548/llama-bench" --list-devices
LD_LIBRARY_PATH="$runtime/rocm" "$runtime/rocm/llama-bench" --list-devices
```

Los dos deben enumerar la Radeon 890M (Vulkan0 y ROCm0). Limitar `LD_LIBRARY_PATH` al proceso de ensayo evita modificar el entorno de Ollama. Los paquetes están fuera del checkout Git y se pueden volver a descargar con estas referencias.

## Microbenchmark reproducible

Desde la raíz del worktree, tras comprobar `ollama ps` vacío y las condiciones térmicas, ejecutar un backend de cada vez con el control Llama 3 Q4_0 instalado. El wrapper `llama_bench.py` resuelve el GGUF directamente desde el manifiesto local, verifica formato y tamaño, selecciona explícitamente el dispositivo, reutiliza el bloqueo, muestreo y límites de memoria del benchmark Ollama, y conserva la salida de llama-bench y los abortos. La ejecución inicial fue una repetición con 512 tokens sintéticos de prefill, 128 de generación y prueba combinada (calentamiento interno del microbenchmark).

```bash
python3 benchmarks/llama_bench.py \
  --binary /tmp/ai-lab-llama-runtime-18e1bd7/vulkan/llama-b13548/llama-bench \
  --device Vulkan0 --model llama3:latest --output benchmarks/results/llama3-vulkan

python3 benchmarks/llama_bench.py \
  --binary /tmp/ai-lab-llama-runtime-18e1bd7/rocm/llama-bench \
  --device ROCm0 --model llama3:latest --output benchmarks/results/llama3-rocm
```

Las opciones fijas son 12 hilos CPU, 512 batch/ubatch, offload solicitado de 99 capas, caché K/V f16, flash attention deshabilitada y mmap. La tasa `pp512` mide el procesamiento de tokens sintéticos, `tg128` la generación y `pg512,128` la operación combinada. La prueba de HTTP de Ollama mide otras condiciones (tokenizer, plantilla, caché, carga y TTFT). Para comparar extremo a extremo será necesario un servidor llama.cpp aislado y un adaptador de benchmark con prompt y opciones equivalentes.

## Comparación HTTP con prompts literales

`llama_http.py` inicia una instancia local temporal de `llama-server` con un único slot en `127.0.0.1:18081`, context 4096, flash attention off, KV f16, batch/ubatch 512, 12 hilos y offload 99. Usa el endpoint nativo `/completion` en streaming SSE, `/tokenize` para conservar el recuento y digest de los IDs de entrada, y los timings nativos para medir prefill y generación. El ejecutor de Ollama ahora admite `--raw` y fija los mismos parámetros de sampling (temperatura 0, semilla 42, top_k 64, top_p 0,95, min_p 0 y repeat_penalty 1). Ambos reciben exactamente el mismo prompt del corpus, sin plantilla de chat. [API nativa de llama-server](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md), [API de generación de Ollama](https://docs.ollama.com/api/generate).

Ejemplo E2B, desde el worktree de benchmarks, con los otros clientes de inferencia inactivos y temperaturas recuperadas entre comandos:

```bash
python3 benchmarks/run.py --models gemma4:e2b --raw --skip-quality \
  --targets 128 512 2048 --limits 128 --repeats 1 --context 4096

python3 benchmarks/llama_http.py \
  --binary /tmp/ai-lab-llama-runtime-18e1bd7/vulkan/llama-b13548/llama-server \
  --device Vulkan0 --model gemma4:e2b \
  --derived-manifest /tmp/ai-lab-llama-runtime-18e1bd7/derived/e2b/verification.json \
  --output benchmarks/results/http-e2b-vulkan

python3 benchmarks/llama_http.py \
  --binary /tmp/ai-lab-llama-runtime-18e1bd7/rocm/llama-server \
  --device ROCm0 --model gemma4:e2b \
  --derived-manifest /tmp/ai-lab-llama-runtime-18e1bd7/derived/e2b/verification.json \
  --output benchmarks/results/http-e2b-rocm
```

En la sesión interactiva original puede ser necesario `sg render -c 'python3 ...'`. El ejecutor carga el servidor y mide `server_startup_s` aparte del tiempo HTTP. El caso `cold` es la primera solicitud de ese servidor recién preparado. En Ollama incluye la carga on-demand dentro de TTFT. Para comparar desde el inicio de la carga, sumar startup y TTFT del servidor (la page cache del SO permanece sin controlar). El caso `warm-same-prompt` repite literalmente el prompt inicial. Los casos variados usan el mismo corpus e identificadores. Se conserva `cache_prompt=true` en llama-server para medir reutilización comparable al comportamiento habitual de Ollama. El resultado nativo distingue `timings.cache_n`, `prompt_n` y `predicted_n`. Se guarda el último registro con sus timings originales y la métrica normalizada (recuento dividido por duración). No se equipara `tokens_cached` del slot a `timings.cache_n`.

Ollama 0.20.5 y llama.cpp 13548 reportaron un recuento distinto para ciertos textos literales, a pesar de que los metadatos de tokenizer y los tensores de texto fueron verificados. Las cifras de prefill deben interpretarse con su recuento efectivo y caché. Los dos backends de llama.cpp sí reportaron el mismo digest de IDs tokenizados. La API de Ollama utilizada no permite demostrar igualdad de todos los IDs con el servidor alternativo solo a partir de sus conteos. `--tokenizer-probe` ejecuta algunos textos sintéticos con una salida de un token (Ollama requiere `--raw`). El probe mide conteos de entrada, sin utilizar la tasa de generación de un solo token como indicador de rendimiento. `--cold-warm-only` limita las pruebas a las dos primeras peticiones para evitar acumulación térmica en campañas largas.

Los límites de seguridad permanecen activos para ambos runtimes. `llama_http.py` vigila la carga y todas las solicitudes, aborta solo su propio proceso temporal cuando se cruza un límite y comprueba que Ollama permanezca inactivo. Al finalizar se cierra la instancia temporal. La campaña corta E4B/26B tuvo pausas de enfriamiento basadas en la lectura del sensor DIMM. Ver los resultados reales y las limitaciones en [PROGRESS.md](../docs/PROGRESS.md).

## Compatibilidad de Gemma 4

Los GGUF de Gemma instalados en Ollama incluyen los tensores de proyección/visión/audio dentro del mismo archivo. La revisión de llama.cpp comprobada carga los tensores de texto, pero rechaza el número total del GGUF combinado. El extractor `derive_gemma_text.py` utiliza las herramientas GGUF oficiales de la revisión fijada para generar una copia con los tensores de texto originales, conservando los metadatos completos y verificando tipo, dimensión, tamaño y SHA-256 de cada tensor. Verifica también el SHA-256 del archivo original frente al manifiesto de Ollama. Los originales se abren en lectura y la copia se guarda fuera del almacén de modelos.

Preparar las herramientas en una carpeta aislada. El archivo fuente descargado en la primera validación tenía SHA-256 `9be05b083310ced880e79c4da748f472eb82b8d22a8066b97cc9c0e3ddb42e30`.

```bash
tools_dir=/tmp/ai-lab-gguf-tools-18e1bd7
revision=18e1bd7e513971330432b4d0f5b217cf5237dbc1
mkdir -p "$tools_dir/src"
curl -fL "https://github.com/ggml-org/llama.cpp/archive/$revision.tar.gz" -o "$tools_dir/source.tar.gz"
printf '%s\n' "9be05b083310ced880e79c4da748f472eb82b8d22a8066b97cc9c0e3ddb42e30  $tools_dir/source.tar.gz" | sha256sum -c -
tar -xzf "$tools_dir/source.tar.gz" -C "$tools_dir/src" "llama.cpp-$revision/gguf-py"
python3 -m venv "$tools_dir/venv"
"$tools_dir/venv/bin/python" -m pip install --only-binary=:all: numpy==2.2.6 PyYAML==6.0.2
```

Desde la raíz del repositorio, comprobar los tests y preparar una copia en una ruta nueva:

```bash
export PYTHONPATH="$tools_dir/src/llama.cpp-$revision/gguf-py"
"$tools_dir/venv/bin/python" -m unittest discover -s benchmarks -v
"$tools_dir/venv/bin/python" benchmarks/derive_gemma_text.py \
  --model gemma4:e2b --output /tmp/ai-lab-llama-runtime-18e1bd7/derived/e2b
```

Si se detuvo durante la verificación y se conserva la copia parcial completa, repetir con `--resume` tras comprobar el estado del equipo. Los informes anteriores se preservan. Únicamente se publica el GGUF definitivo cuando todas las comprobaciones pasan. Añadir `--derived-manifest /tmp/ai-lab-llama-runtime-18e1bd7/derived/e2b/verification.json` al comando de `llama_bench.py` para ensayar sus pesos verificados.

El selector de `llama_bench.py` admite tags explícitos de modelos instalados (`modelo:tag` o `namespace/modelo:tag`) del registro Ollama local y exige un único GGUF válido. Este mecanismo y las métricas de los benchmarks son reutilizables para otros modelos compatibles. El extractor de tensores multimodales es específico de los tres Gemma auditados y otros formatos necesitan una revisión de compatibilidad individual. El watchdog utiliza también el máximo de temperatura anunciado por el sensor DIMM si está disponible. Conservar los intervalos de enfriamiento entre backends cuando la temperatura acumulada se acerque al umbral.

## Tokenizer nativo de Gemma 4 y calidad de chat (2026-12-22)

Los paquetes y artefactos grandes ahora se conservan en `~/ai-lab-experiments`, fuera del checkout del servicio y del directorio temporal que se perdió tras el reinicio. Usar `runtime=$HOME/ai-lab-experiments/runtimes/18e1bd7` para la preparación anterior y un worktree independiente en `~/ai-lab-experiments/worktree`.

En Ollama v0.20.5, el [conversor Gemma 4](https://github.com/ollama/ollama/blob/v0.20.5/convert/convert_gemma4.go) escribe `tokenizer.ggml.model=llama` y `tokenizer.ggml.pre=gemma4`. Su [implementación del modelo](https://github.com/ollama/ollama/blob/v0.20.5/model/models/gemma4/model.go) usa BPE con normalizador SentencePiece. [llama.cpp 13548](https://github.com/ggml-org/llama.cpp/blob/18e1bd7e513971330432b4d0f5b217cf5237dbc1/src/llama-vocab.cpp) selecciona SPM para `llama` y BPE para `gemma4`. El cambio explícito de esa sola etiqueta en una copia de vocabulario reproduce los 29 vectores de referencia de Ollama. El cambio es específico del formato Gemma 4 auditado.

Desde el worktree, con el entorno GGUF preparado según el apartado anterior y el runtime persistente, descargar el código de Ollama v0.20.5 para acceder a `model/models/gemma4/tokenizer_reference_test.go` (archivo fuente tar.gz SHA-256 `5bc50226f3cd3a29861fe1af6f007be27d2bdfa3ec002788189364b774fec291`). Después, ejecutar de uno en uno:

```bash
root=$HOME/ai-lab-experiments
runtime=$root/runtimes/18e1bd7
export PYTHONPATH="$root/sources/llama.cpp-18e1bd7e513971330432b4d0f5b217cf5237dbc1/gguf-py"
"$root/gguf-venv/bin/python" benchmarks/tokenizer_audit.py \
  --binary "$runtime/vulkan/llama-b13548/llama-tokenize" \
  --reference "$root/sources/ollama-0.20.5/model/models/gemma4/tokenizer_reference_test.go" \
  --model gemma4:e2b --output "$root/results/e2b-tokenizer-audit"
"$root/gguf-venv/bin/python" benchmarks/derive_gemma_text.py \
  --model gemma4:e2b --native-gemma-tokenizer --output "$root/derived/e2b-native-tokenizer"
python3 benchmarks/llama_http.py \
  --binary "$runtime/vulkan/llama-b13548/llama-server" --device Vulkan0 \
  --model gemma4:e2b --derived-manifest "$root/derived/e2b-native-tokenizer/verification.json" \
  --explicit-token-ids --output benchmarks/results/e2b-native-vulkan
```

La variante del extractor verifica todos los tensores de texto, la huella del original y exactamente un cambio en los metadatos. `--explicit-token-ids` solicita al tokenizer los IDs sin añadir automáticamente BOS y envía la secuencia numérica a `/completion`. Para evaluar calidad con una sola intervención de usuario, añadir `--gemma4-chat --quality-only` a llama-server y usar `python3 benchmarks/run.py --models gemma4:e2b --gemma4-chat --quality-only --context 4096 --limits 128` para Ollama. La plantilla de texto se contrastó con el [renderer v0.20.5](https://github.com/ollama/ollama/blob/v0.20.5/model/renderers/gemma4.go). Ambos ejecutores guardan la huella del prompt renderizado y aplican el mismo corpus y scorers. El modo chat implementa esta plantilla concreta para una intervención sin herramientas, imágenes ni pensamiento. Para otros modelos deberá verificarse la plantilla y tokenizer correspondientes. Las mediciones antiguas con etiqueta original se conservan como evidencia de la discrepancia.

## Repeticiones de cierre y contexto

Se utiliza `--cold-warm-only --warm-repeats 3 --targets 128 --limits 64 --context 4096` para medir una carga fría y tres peticiones idénticas calientes con el mismo modelo residente. El límite de 64 tokens reduce la exposición térmica de la campaña, especialmente en E4B y 26B. Las tres repeticiones calientes permiten informar mediana, mínimo, máximo y desviación estándar muestral. La primera petición aporta una observación fría por campaña; para estimar la distribución de carga hay que reiniciar el runtime de prueba (o descargar el modelo en Ollama) entre campañas. Se conserva `groups.json` junto a los datos brutos. El parámetro `--warm-repeats` admite cualquier entero positivo y conserva una repetición por defecto.

Usar el mismo comando Ollama documentado arriba, sustituyendo sus opciones de longitud por las indicadas y manteniendo `--raw --skip-quality`. Para llama-server, seleccionar el dispositivo y manifiesto verificado correspondiente a E2B, E4B o 26B y conservar `--explicit-token-ids`. Los tres tamaños de Gemma se derivan con `--native-gemma-tokenizer`, tras ejecutar `tokenizer_audit.py` para el tag correspondiente. Para las pruebas de calidad, usar `--gemma4-chat --quality-only --context 4096 --limits 128`.

Para aislar el presupuesto de contexto, repetir la misma petición con `--cold-warm-only --targets 2048 --limits 32 --context 4096` y `--context 8192`. El prompt y el límite de salida permanecen fijos. En llama-server añadir `--disable-prompt-cache` (envía `cache_prompt=false`) y verificar `timings.cache_n`; en Ollama la reutilización no se puede cuantificar con los campos que devuelve la versión fijada, por lo que la TTFT de la primera petición es la referencia más comparable. El uso de `--context` modifica la capacidad configurada, no la longitud efectiva de entrada. Las pruebas utilizan el mismo control de memoria y temperatura y los grupos registran cada fallo.

Entre campañas esperar a que el sensor DIMM indique 44,5 °C o menos y `ollama ps` esté vacío. Ejecutar un único modelo y runtime cada vez. Si una guarda de RAM, swap o temperatura detiene una campaña, conservar su directorio y repetir una vez tras el enfriamiento, en un directorio con sufijo `-retry`. Las condiciones de prueba y sus resultados permanecen identificables por `metadata.json`.

Gemma 4 26B puede emitir un canal de pensamiento vacío aun con `think=false`. En el modo `--gemma4-chat` se preservan los tokens `<|channel>` y `<channel|>` mediante el campo nativo `preserved_tokens` de la revisión fijada. El ejecutor descarta incrementalmente el contenido delimitado por esos marcadores y guarda `raw_output` además de `output`. `ttft_first_s` incluye el primer fragmento generado y `ttft_visible_s` mide el primer fragmento visible. Se conserva el texto literal fuera del canal. Esto reproduce el comportamiento del parser Ollama para el modo de chat de texto, sin herramientas ni pensamiento habilitado. Los resultados previos al filtro quedan identificados por su hash del ejecutor y se conservan para diagnosticar las diferencias.
