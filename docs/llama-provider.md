# Gateway · Proveedor llama.cpp

La fase 5.4 añade una interfaz común de proveedores en `src/domain/inferenceProvider.ts`. Ollama y llama.cpp convierten sus protocolos NDJSON/SSE a eventos de inicio, fragmento y finalización. El servicio de conversación conserva la cola única, cancelación, backpressure y cálculo de métricas. El cliente utiliza los endpoints existentes.

## Runtimes y artefactos

El artefacto de referencia inicial es el GGUF E2B de texto derivado y verificado de Gemma 4, con tokenizer nativo, cuantización Q4_K_M, 6178839072 bytes y SHA-256 `dd5b0c84716c320785457ce17cb3368026c2538b3b28db290b88a1c72176e2e2`. El build verificado es b13548, commit upstream `18e1bd7e513971330432b4d0f5b217cf5237dbc1`. Referencias de derivación, licencias, comprobaciones y configuración GPU en [LLAMA_CPP.md](../benchmarks/LLAMA_CPP.md) y [runtime-campaigns.csv](../benchmarks/baselines/runtime-campaigns.csv). API de llama-server de la revisión fijada en [documentación upstream](https://github.com/ggml-org/llama.cpp/blob/18e1bd7e513971330432b4d0f5b217cf5237dbc1/tools/server/README.md).

El catálogo incorpora la entrada explícita `gemma4:e2b-llama-vulkan` cuando se habilita el gestor. El perfil GPU, la revisión, el digest, el tamaño, la cuantización y el contexto deben coincidir entre catálogo y gestor. Para ROCm0 se declara otra entrada con sus propias mediciones y dispositivo. Solo se anuncian capacidades de texto para estos GGUF derivados. Los perfiles fast, balanced, quality y auto conservan candidatos Ollama hasta validar la integración de OpenWebUI con el gateway.

## Coordinación

- El gestor Node escucha por HTTP únicamente en loopback, con un token dedicado. El servidor llama.cpp también escucha en loopback y recibe una clave aleatoria de proceso. Los clientes públicos siguen usando el gateway HTTPS y su credencial Bearer.
- El gestor reserva el modelo antes de verificar el archivo, valida su SHA-256 por streaming, comprueba revisión del binario y enumeración de la Radeon 890M, verifica que Ollama está vacío y que hay memoria suficiente, y arranca un único `llama-server` con los parámetros del benchmark. Las rutas de binarios y pesos proceden de configuración administrativa.
- El gestor mantiene la reserva hasta que el proceso termina. Los clientes lentos aplican backpressure a la lectura de la respuesta. Un identificador por operación permite cancelar la solicitud que posee el proceso, evitando afectar a otro cliente.
- Con el gestor habilitado, Ollama utiliza keep_alive=0. Si existe un residente de Ollama, el gateway y el gestor rechazan la carga de llama.cpp. Antes de despachar Ollama, el gateway comprueba que el gestor no posee recursos. El gestor termina su proceso por cada solicitud, incluida una cancelación, y el gateway verifica la liberación antes de entregar la siguiente reserva.
- La coordinación abarca las peticiones del gateway y del gestor. Durante esta etapa, una petición directa a Ollama desde otro cliente debe coordinarse para evitar iniciar un segundo runner mientras llama.cpp se ejecuta. La conexión de OpenWebUI al gateway y el control de acceso directo se gestionan en fases posteriores.

Los contadores de uso se toman del proveedor. El adaptador llama.cpp convierte los tiempos en milisegundos a nanosegundos para la función común de métricas; las métricas ausentes permanecen nulas. El tiempo de carga mide desde el arranque del proceso hasta su disponibilidad; el TTFT observado incluye la verificación previa del artefacto y la carga. Los números históricos de TTFT de llama.cpp proceden de la campaña con servidor ya preparado, por lo que conservan las condiciones originales.

## Configuración administrativa

El servicio es opcional, con `backend_llama_enabled: false` por defecto. El rol backend incluye la unidad `ai-lab-llama.service` que ejecuta el JavaScript compilado con una cuenta dinámica propia, grupos render/video y acceso a los dispositivos GPU del GEEKOM. El backend mantiene su aislamiento anterior. Provisionar los artefactos y ejecutables verificados en directorios de solo lectura accesibles a la cuenta de servicio (por ejemplo `/opt/ai-lab/llama`). La instalación de esos archivos, las credenciales y la activación del servicio se realizan durante una ventana autorizada.

Variables Ansible: `backend_llama_enabled`, `backend_llama_manager_port` (18082), `backend_llama_manager_config_file` y `backend_llama_manager_token_file`. Los dos archivos de configuración/credencial requieren propietario root, modo 0400 o 0600. El token debe coincidir entre la unidad gateway y la unidad manager.

Ejemplo de archivo JSON administrativo para la entrada de referencia:

```json
{
  "binary": "/opt/ai-lab/llama/vulkan/llama-server",
  "runtimeVersion": "18e1bd7e513971330432b4d0f5b217cf5237dbc1",
  "device": "Vulkan0",
  "context": 4096,
  "port": 18082,
  "runnerPort": 18081,
  "startupTimeoutMs": 120000,
  "models": [
    {
      "name": "gemma4:e2b-llama-vulkan",
      "path": "/opt/ai-lab/llama/models/e2b-text.gguf",
      "digest": "dd5b0c84716c320785457ce17cb3368026c2538b3b28db290b88a1c72176e2e2",
      "size": 6178839072,
      "quantization": "Q4_K_M",
      "peakVramBytes": 1861623808,
      "estimatedRamBytes": 1073741824
    }
  ]
}
```

La reserva de 1 GiB de RAM general para esta entrada es un margen operativo inicial conservador. El catálogo conserva el mínimo de RAM y el pico de VRAM medidos en la campaña Vulkan. El gestor configura el directorio de bibliotecas junto al ejecutable y no descarga pesos.

Para ejecutar en un entorno aislado con los permisos GPU ya disponibles:

```bash
npm run build
LLAMA_MANAGER_CONFIG_FILE=/path/to/manager.json \
  LLAMA_MANAGER_TOKEN_FILE=/path/to/token node dist/management/llamaManager.js
```

En otra terminal, usar `PORT=18083`, `LLAMA_MANAGER_URL=http://127.0.0.1:18082` y el mismo `LLAMA_MANAGER_TOKEN_FILE` con `npm start`. Consultar `GET /v1/models` y enviar el modelo explícito a `POST /v1/chat/completions`. Para probar secuencialmente Ollama, seleccionar `gemma4:e2b` tras confirmar `/usage` vacío y `ollama ps` vacío. Vigilar RAM, swap y temperatura durante toda la prueba.

## Validación local

Con Node 26.15.1, ejecutar `npm run typecheck` y `npm test` (opcionalmente con `OPENAI_TEST_PYTHON`). Los tests usan un runner simulado y verifican identidad del artefacto, SSE fragmentado, métricas normalizadas, secuencia de proveedores, exclusión de residentes, cancelación, autenticación y propiedad de la operación.

En el GEEKOM se verificó la ejecución real de la variante Vulkan E2B en un gestor aislado, bajo el usuario de ensayo con acceso GPU existente. La respuesta OpenAI fue HTTP 200 (30 tokens de entrada, 9 de salida, finish_reason=stop) y el estado del gestor quedó vacío. La siguiente petición Ollama en la misma API fue cancelada por el límite de crecimiento de swap de 256 MiB. Ollama descargó su runner después de cancelar. Falta repetir la comparación consecutiva completa cuando se recupere el margen de memoria y validar las unidades systemd con su cuenta de servicio en un entorno de ensayo. No se aplicaron cambios al servicio activo.

En la fase 5.8 (2026-12-23), dos inferencias consecutivas reales por la API validaron la secuencia Vulkan E2B y Ollama E2B, con `think=false`, temperatura 0, semilla 42, contexto 4096 y límite 16 tokens. Ambas respondieron HTTP 200 con contenido visible y finalizaron con los dos gestores vacíos. Ver [evidencia](../benchmarks/baselines/2026-12-23-gateway/runtime-sequence.json).
