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
