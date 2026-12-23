> Referencia histórica de fase 3 para el contrato heredado de /chat. Consulta la [guía actual](../README.md).

# Backend de inferencia (fase 3)

Backend con módulos ES nativos de Node.js 26 y Express. La versión de desarrollo está fijada en `.nvmrc`. El proveedor actual es Ollama. El ejecutor de benchmarks permanece independiente.

## API HTTP y HTTPS

- `GET /health` devuelve `200 {"status":"ok"}` si el proceso HTTP está operativo.
- `POST /chat` acepta un objeto JSON con `prompt` (texto no vacío), `model` (tag local opcional), `stream_format` (`text` por defecto o `json`) y `think` (booleano opcional, con el valor predeterminado del modelo si se omite). El tag sin versión se resuelve a `:latest`.

Los siguientes ejemplos corresponden al desarrollo local por loopback, sin credenciales configuradas.

```bash
curl -N http://127.0.0.1:3000/chat \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"Say hello in one short sentence."}'

curl -N http://127.0.0.1:3000/chat \
  -H 'Content-Type: application/json' \
  -d '{"model":"gemma4:e2b","prompt":"Return OK.","think":false,"stream_format":"json"}'
```

La respuesta exitosa usa `text/event-stream; charset=utf-8`. En modo `text` se mantienen los fragmentos de contenido mediante eventos `data:` sin nombre, con una línea `data:` por línea de texto. En modo `json` se emiten eventos `delta` con un objeto `{"text":"..."}` que conserva caracteres y saltos de línea de forma exacta. Ambos formatos terminan con el evento `metrics` (JSON) seguido de `data: [DONE]`. El texto de pensamiento del modelo no se mezcla con el contenido visible. El reemplazo de las antiguas líneas métricas mal formadas por el evento `metrics` es un cambio observable; el consumidor puede procesarlo por nombre. Los clientes que requieren todos los caracteres originales o contenido literal `[DONE]` deben usar `stream_format: json`.

Ejemplo de framing (métricas abreviadas):

```text
event: delta
data: {"text":"OK"}

event: metrics
data: {"model":"gemma4:e2b","eval_count":2,"generation_tps":48.77}

data: [DONE]

```

Antes de abrir SSE, los fallos se devuelven como JSON con la propiedad `error`. Durante SSE se emite `event: error` con la misma estructura, sin `[DONE]` ni métricas de éxito. Si la conexión se pierde o queda bloqueada al vencer el plazo, se cierra el socket. Un estado HTTP 200 del stream no implica que la generación haya terminado correctamente.

| HTTP | Motivo antes de SSE |
|---|---|
| 401 | Token Bearer ausente o inválido cuando está configurado |
| 400 | JSON, prompt, tag, `think` o formato inválido |
| 403 | Modelo fuera de la lista permitida |
| 404 | Modelo local ausente o remoto |
| 409 | Otro modelo residente, o el mismo tag con digest diferente |
| 413 | Prompt o cuerpo demasiado grande |
| 422 | Artefacto fuera del presupuesto de tamaño |
| 429 | Cola de generación llena |
| 502 | Error de comunicación/protocolo de Ollama o HTTP upstream no exitoso |
| 503 | RAM o VRAM disponible insuficiente |
| 504 | Plazo de solicitud agotado |

## Acceso desde la LAN (fase 4.3)

El despliegue Ansible selecciona la dirección IPv4 de la LAN y HTTPS con un certificado firmado por una CA local confiable. El cliente debe confiar en esa CA y conectar a la IP incluida en el SAN del certificado. `/chat` exige `Authorization: Bearer <token>` antes de interpretar el cuerpo o consultar Ollama. `/health` mantiene su respuesta mínima sin token. Las comparaciones usan SHA-256 y `timingSafeEqual`; el proceso no registra ni devuelve el token. Los archivos de credenciales de systemd están fuera del repositorio.

En el cliente, crear un archivo privado de cabeceras (modo 0600) que contenga `Authorization: Bearer <token>` y conservar la CA pública instalada o en un archivo. Definir `AI_LAB_BACKEND_URL`, `AI_LAB_BACKEND_CA` y `AI_LAB_BACKEND_AUTH_HEADER` con la URL HTTPS/base y rutas correspondientes:

```bash
curl --cacert "$AI_LAB_BACKEND_CA" "$AI_LAB_BACKEND_URL/health"
curl -N --cacert "$AI_LAB_BACKEND_CA" \
  --header "@$AI_LAB_BACKEND_AUTH_HEADER" \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"Return OK.","model":"gemma4:e2b","think":false}' \
  "$AI_LAB_BACKEND_URL/chat"
```

Sin credenciales se permite HTTP únicamente en direcciones de loopback numéricas (`127.0.0.1` y `::1`) para desarrollo. En producción, el token siempre está configurado. No usar `curl -k`, credenciales en URLs, ni colocar tokens literales en comandos o logs. La prueba HTTPS automatizada usa OpenSSL para generar un certificado desechable y verifica el rechazo de clientes que no confían en él.

## Configuración

| Variable | Predeterminado | Función |
|---|---|---|
| `HOST` | `127.0.0.1` | Dirección de escucha; fuera de loopback requiere token y TLS |
| `PORT` | `3000` | Puerto HTTP o HTTPS |
| `BACKEND_API_KEY_FILE` | — | Archivo con token URL-safe de 32–256 caracteres |
| `BACKEND_TLS_CERT_FILE` | — | Archivo PEM del certificado del servidor |
| `BACKEND_TLS_KEY_FILE` | — | Archivo PEM de la clave privada TLS |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Origen del proveedor, definido por el operador |
| `OLLAMA_MODEL` | `gemma4:e4b` | Modelo predeterminado, de acuerdo con Ansible |
| `OLLAMA_ALLOWED_MODELS` | sin definir | Lista opcional de tags separados por comas |
| `OLLAMA_MAX_MODEL_BYTES` | `21474836480` (20 GiB) | Límite del tamaño reportado por el inventario local |
| `OLLAMA_MIN_AVAILABLE_RAM_BYTES` | `2147483648` (2 GiB) | RAM general disponible antes de la petición |
| `OLLAMA_VRAM_RESERVE_BYTES` | `2147483648` (2 GiB) | Reserva en VRAM disponible antes de una carga fría |
| `OLLAMA_NUM_CTX` | `65536` | Contexto para Gemma 4 en Ollama. Los modelos sin registrar quedan limitados a 4096 |
| `OLLAMA_KEEP_ALIVE` | `30s` | Residencia para reutilizar un modelo; `0` para soltarlo tras el uso |
| `CHAT_MAX_PROMPT_BYTES` | `65536` | Límite UTF-8 de entrada (independiente del límite de contexto) |
| `CHAT_TIMEOUT_MS` | `240000` | Plazo total desde la entrada al handler, incluida la cola |
| `CHAT_QUEUE_LIMIT` | `1` | Esperas FIFO además de una solicitud activa; `0` para rechazar sin esperar |

Los valores de memoria predeterminados corresponden al equipo auditado. La admisión consulta `/api/tags` y `/api/ps`, comprueba `MemAvailable` y, para una carga fría, los contadores de VRAM de DRM si están disponibles. Son estimaciones previas, con reserva de memoria para buffers y KV; no garantizan la huella exacta del runtime. El límite de 20 GiB excluye los Q8 locales de mayor tamaño y admite los tres Gemma de referencia en las condiciones medidas. El contexto solicitado no es un recuento de tokens del prompt. Ollama aplica sus propios límites a la entrada efectiva.

Cada proceso backend tiene una sola generación activa, con cola acotada y cancelable. Si hay otro modelo residente devuelve 409 y no solicita una descarga forzada. Para cambiar de modelo esperar a que expire la residencia (`30s` por defecto) o usar `OLLAMA_KEEP_ALIVE=0` si se prefiere descargar tras cada petición. La verificación de residencia es una consulta puntual y la cola solo serializa las llamadas de este proceso; los clientes directos de Ollama/OpenWebUI quedan sujetos al scheduler de Ollama. La coordinación global se aborda en la fase de configuración del servicio. No se modifican los ajustes de Ollama ni se descargan modelos nuevos por API.

## Métricas

- `prompt_eval_count`, `eval_count`, `prompt_eval_cached_count` y `done_reason` proceden del registro NDJSON terminal. `prompt_uncached_count` se calcula solo con contador de caché válido.
- `total_duration_s`, `load_duration_s`, `prompt_eval_duration_s` y `eval_duration_s` convierten las duraciones nativas de ns a segundos. `generation_tps` es `eval_count / eval_duration_s`; `prefill_tps` usa el conteo sin caché cuando está disponible y el conteo reportado en otro caso (`prefill_basis`). Campos ausentes o tasas sin duración positiva se representan con `null`. Una generación muy corta no representa el rendimiento sostenido.
- `ttft_first_s` mide desde el inicio de `/api/generate` hasta el primer fragmento generado, incluido pensamiento. `ttft_visible_s` mide hasta el primer fragmento de texto visible. Ambos usan reloj monotónico y pueden ser `null`.
- `queue_s` mide la espera de admisión FIFO, `admission_s` la comprobación de inventario y memoria, `elapsed_s` el intervalo de generación HTTP hasta el registro terminal y `request_elapsed_s` su suma desde la entrada al handler. Incluyen la recepción y escritura de contenido; los tiempos de red del cliente fuera del backend no se miden.

Referencias del proveedor: [generación](https://docs.ollama.com/api/generate), [modelos locales](https://docs.ollama.com/api/tags), [residencia](https://docs.ollama.com/api/ps).

## Validación y despliegue

Los tests de seguridad requieren `openssl` en PATH. Desde un worktree independiente, con Node.js 26 y un momento sin inferencia externa:

```bash
npm ci --omit=dev
npm test
HOST=127.0.0.1 PORT=13000 OLLAMA_MODEL=gemma4:e2b OLLAMA_KEEP_ALIVE=0 npm start
```

En otra terminal, comprobar `ollama ps` vacío y las guardas de memoria/temperatura de [benchmarks](../benchmarks/README.md), consultar `http://127.0.0.1:13000/health` y ejecutar el segundo ejemplo `/chat` con puerto 13000 y prompt `Answer with exactly the word OK.`. Para verificar cancelación usar un prompt de respuesta larga y desconectar tras el primer fragmento. Comprobar que Ollama libera el modelo y que el puerto de ensayo queda libre al finalizar el proceso temporal. Los tests automatizados usan únicamente un upstream local simulado, sin descargar ni cargar modelos reales.

El despliegue se realiza en una ventana acordada tras revisar la rama. El checkout habitual está vinculado al servicio systemd. Registrar el commit activo, revisar variables de entorno, comprobar `npm test` y preparar la revisión seleccionada en un directorio aislado antes de cambiar el checkout o reiniciar `ai-backend`. Ejecutar el smoke de `/health` y `/chat` y verificar Ollama, OpenWebUI y Qdrant. Si hay regresión, restaurar la revisión y configuración de la aplicación anterior y reiniciar únicamente `ai-backend`. El procedimiento requiere la autorización de despliegue; no se ha aplicado durante el desarrollo de esta fase.
