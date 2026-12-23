# AI Lab 0.4.0 · Gateway release

## Observabilidad

`journalctl -u ai-backend -o cat` contiene eventos JSON estructurados. Cada petición tiene un `request_id` generado por el servidor, devuelto también en la cabecera `X-Request-Id`. Los eventos asociados comparten el mismo identificador.

| Evento | Campos principales |
|---|---|
| `request` | endpoint normalizado, estado efectivo, resultado, duración total en ms |
| `request_failure` | estado efectivo, cancelación, timeout (también después de cabeceras SSE) |
| `model_routing` | modelo, proveedor, perfil y alternativas rechazadas antes del despacho |
| `inference` | cola, admisión, carga, prefill, TTFT, generación, tokens/s, razón final, etapa RAG previa |
| `inference_resources` | mínimo de RAM y VRAM disponibles, pico RSS del gateway, número de muestras |
| `embedding` | modelo, proveedor, tamaño del lote, cola, admisión, duración y tokens |
| `embedding_release` | duración de la comprobación de descarga |
| `embedding_resources` | muestras de memoria durante embedding y descarga |
| `rag_retrieval` | colección, resolución del alias, embedding, recuperación, cantidad recuperada e incluida |

Los tiempos de `inference` conservan segundos y los contadores nativos de Ollama se convierten de nanosegundos. La métrica `queue_s` termina en la adquisición de la reserva. Para RAG, `rag_pre_generation_s` mide la etapa de embeddings y recuperación previa a la admisión generativa. TTFT se mide desde el despacho al primer fragmento generado, con una métrica separada para el primer texto visible. `request.elapsed_ms` incluye entrega HTTP y backpressure. Las muestras cada 500 ms describen memoria disponible del host e iGPU y RSS del gateway; si un contador no existe se comunica `null`. Los logs excluyen prompts, respuestas, documentos, cabeceras y credenciales.

## OpenWebUI

El contenedor de referencia utiliza red host y una versión fijada de OpenWebUI. La opción Ansible `backend_openwebui_gateway_trust=true` copia solo la CA pública a su almacén de certificados, actualiza el bundle y reinicia el contenedor cuando cambia la confianza. Comprueba HTTPS y el nombre/IP desde Python dentro del contenedor. Se conserva el volumen existente y la verificación TLS permanece activada. La versión instalada usa el almacén TLS del sistema; versiones actuales también ofrecen variables para bundles personalizados ([documentación OpenWebUI](https://docs.openwebui.com/troubleshooting/models-unreachable/)).

Desde la cuenta de administración de OpenWebUI, abrir Settings → Connections → OpenAI-Compatible, introducir `https://LAN_IPV4:3000/v1` y el token Bearer del gateway, verificar y guardar. Mantener otras conexiones y añadir esta de forma gradual. Si se seleccionan modelos generativos en OpenWebUI, usar la conexión del gateway para que las solicitudes compartan su cola de inferencia. Las conexiones directas a Ollama necesitan coordinación cuando se activa llama.cpp. [Guía OpenAI-compatible](https://docs.openwebui.com/getting-started/quick-start/connect-a-provider/starting-with-openai-compatible/).

El ensayo `ansible/maintenance/rehearsalGateway.py` usa exclusivamente el VM `ai-lab-44-vm`. Su servidor sintético permite probar autenticación, verificación de CA, inventario y respuestas JSON/SSE a través de OpenWebUI, restaurando la configuración original de proveedores al terminar. Las inferencias GPU reales se validan por separado en el GEEKOM.

## Validación reproducible

```bash
npm ci
npm run typecheck
npm test
python3 -m unittest discover -s ansible/maintenance -p 'test_*.py' -v
```

Para comparar con la campaña de Ollama del 21 de diciembre, `node benchmarks/gatewayEvaluate.mjs /tmp/gateway-evaluation.json` reutiliza el prompt, modelo/digest, semilla, temperatura, contexto 4096 y límite de salida de los casos frío y caliente. El gateway usa Chat Completions y el baseline la API Generate, por lo que se registran los conteos de entrada reales y la diferencia de plantilla. El script comprueba residencia inicial, memoria y temperatura y espera la expiración de la residencia corta al acabar. Ejecutar solo durante un intervalo sin inferencias activas.

## Despliegue posterior a 4.4

Esta actualización utiliza un checkout detached revisado, preservando el release 4.4 activo y sus datos. Los pasos de la migración inicial 4.4 no se repiten: Qdrant ya está limitado a loopback, el firewall está instalado y las credenciales se conservan. El script inicial `deploy.sh` y su rollback tienen precondiciones específicas de 4.4. Ver el procedimiento de actualización y recuperación en [ansible/GATEWAY-RELEASE.md](../ansible/GATEWAY-RELEASE.md).


## Resultados locales · 2026-12-23 UTC

| E2B, 128 tokens generados | TTFT frío | TTFT caliente | Tokens/s frío | Tokens/s caliente |
|---|---:|---:|---:|---:|
| Baseline Ollama Generate (21 dic) | 3,718 s | 0,243 s | 24,00 | 24,71 |
| Gateway Chat Completions | 4,130 s | 0,199 s | 23,32 | 24,69 |

Se verificó el mismo digest, Ollama 0.20.5, contexto 4096 y residencia 100 % GPU (7716247936 bytes). El gateway reportó 148 tokens de entrada, 128 de salida en ambas peticiones. RAM mínima 3815735296 bytes, swap +118718464, DIMM máximo 45,75 °C. Ollama quedó vacío. La secuencia explícita llama.cpp Vulkan y Ollama también se completó con texto visible, `think=false` y liberación verificada, RAM mínima 4497510400 bytes, swap +95490048 y DIMM 45,25 °C. Los datos se conservan en [baselines/2026-12-23-gateway](../benchmarks/baselines/2026-12-23-gateway/).

El VM Ubuntu 24.04 aislado validó el backup SHA-256/SQLite, la migración del contenedor Qdrant sintético desde su estado previo de rollback, y una segunda ejecución completa con `ok=103 changed=0 failed=0`. El ensayo OpenWebUI verificó CA, autenticación, inventario y respuestas JSON/SSE a través de su API administrativa, con upstream sintético. Se verificaron TLS/Bearer y puertos privados desde el host en la LAN aislada del VM. El VM quedó detenido. La producción se desplegó desde el release detached `5.8-29e2ff7` en 192.168.1.39. Backup `gateway-5.8-29e2ff7` verificado, segunda convergencia sin cambios. El primer smoke fue cancelado por la guarda de recursos; el reintento posterior pasó con HTTP 200 y 100 % GPU. OpenWebUI verificó HTTPS desde su almacén de certificados. El propietario eligió añadir la conexión desde la administración de OpenWebUI después de instalar la CA. Pendiente comprobar desde otro cliente LAN físico.
