# Gateway · Capacidades avanzadas

La fase 5.5 amplía `POST /v1/chat/completions` con visión, llamadas a funciones, JSON estructurado y un canal de razonamiento separado. El catálogo determina si un modelo puede atender las capacidades solicitadas. Los modelos Gemma registrados en Ollama anuncian visión, herramientas y pensamiento en `/api/show`; el runtime proporciona constraints JSON. Los GGUF derivados de llama.cpp siguen habilitados para texto solamente en esta fase. Los modelos instalados sin catálogo conservan el contrato explícito de texto.

Referencias de protocolo: [Ollama Vision](https://docs.ollama.com/capabilities/vision), [Tool Calling](https://docs.ollama.com/capabilities/tool-calling), [Structured Outputs](https://docs.ollama.com/capabilities/structured-outputs), [Thinking](https://docs.ollama.com/capabilities/thinking).

## Visión

Usar partes de mensaje del formato OpenAI, con `image_url.url` como data URL local. Se admiten PNG, JPEG y WebP, con base64 canónico, MIME coherente con la cabecera, terminación de formato, dimensiones y tamaño comprobados. El límite es de 2 imágenes por conversación, 1 MiB por imagen y 4 Mi píxeles por imagen. Se admite detail omitido o auto. El gateway no abre archivos locales ni descarga URLs; Ollama recibe los bytes codificados. La validación de cabecera y terminación no sustituye al decodificador completo del proveedor.

```json
{
  "model": "fast",
  "messages": [
    {
      "role": "user",
      "content": [
        {"type": "text", "text": "Describe la imagen."},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,<BASE64>"}}
      ]
    }
  ]
}
```

El presupuesto textual excluye el base64. El router reserva 1024 tokens estimados de contexto, 256 MiB RAM y 512 MiB VRAM adicionales por imagen, incluyendo peticiones con modelo residente. Son márgenes iniciales conservadores, pendientes de mediciones específicas de visión. Los tres Gemma de referencia usan un contexto de 65 536 tokens en Ollama.

## Herramientas

Omitir `tools` o enviar `[]` desactiva las herramientas. Se aceptan hasta 64 funciones declaradas con nombre, descripción y JSON Schema de parámetros. Native Ollama recibe el objeto de argumentos; OpenAI recibe su representación JSON serializada, un ID propio por llamada y finish_reason=tool_calls. En SSE, cada llamada usa un índice y un ID estable. El resultado histórico debe referenciar mediante tool_call_id una llamada de asistente anterior y no resuelta; el gateway traduce ese ID al nombre nativo de la función. El cliente ejecuta las funciones y proporciona resultados, el gateway no ejecuta herramientas ni código generado.

```json
{
  "model": "balanced",
  "messages": [{"role": "user", "content": "Consulta la temperatura en Barcelona."}],
  "tools": [{
    "type": "function",
    "function": {
      "name": "get_temperature",
      "description": "Get the temperature for a city",
      "parameters": {
        "type": "object",
        "properties": {"city": {"type": "string"}},
        "required": ["city"]
      }
    }
  }]
}
```

Se soporta tool_choice=auto (valor por defecto) o none. La elección obligatoria/específica y parallel_tool_calls=false se rechazan explícitamente porque el runtime fijado no ofrece esa garantía. Las funciones devueltas por el modelo se validan frente a las definiciones permitidas y sus esquemas antes de entregarlas al cliente.

## JSON estructurado

Se admiten response_format con type=text, json_object o json_schema. Se envía el constraint nativo format a Ollama y la respuesta visible se analiza como JSON y valida con Ajv antes de entregarse. Los esquemas locales compatibles con JSON Schema draft-07 tienen un límite de 16 KiB y profundidad 32; referencias externas o esquemas asíncronos no son compatibles. Las expresiones regulares se evalúan con RE2, que rechaza construcciones incompatibles. Los formatos o palabras clave no reconocidos por el compilador se rechazan con 400. La salida estructurada tiene un límite de 256 KiB. En streaming se acumula el contenido visible y se envía tras validarlo; cualquier salida inválida devuelve 502 antes de emitir contenido JSON sin validar.

```json
{
  "model": "fast",
  "messages": [{"role": "user", "content": "Devuelve un objeto JSON con color igual a rojo."}],
  "response_format": {
    "type": "json_schema",
    "json_schema": {
      "name": "color",
      "strict": true,
      "schema": {
        "type": "object",
        "properties": {"color": {"type": "string"}},
        "required": ["color"],
        "additionalProperties": false
      }
    }
  }
}
```

El gateway valida siempre el esquema solicitado, incluso cuando strict=false. Ollama 0.20.5 con Gemma 4 presenta una incompatibilidad conocida al combinar format y think=false, reproducida con E2B en este equipo. Las entradas afectadas declaran structuredRequiresThinking; las solicitudes estructuradas sin think explícito activan el pensamiento nativo sin publicar ese canal, y think=false o reasoning_effort=none se rechazan con 422 antes de inferir. [Incidencia upstream #15260](https://github.com/ollama/ollama/issues/15260). La combinación de JSON estructurado y herramientas activas se rechaza explícitamente, mientras que visión y JSON pueden combinarse.

## Razonamiento

La extensión booleana think permite solicitar o deshabilitar pensamiento conforme al protocolo Ollama; reasoning_effort=none equivale a think=false. Los niveles nominales no se anuncian para los modelos actuales y se rechazan. Con think=true se devuelve reasoning_content como campo adicional en respuestas completas y deltas SSE, separado de content. Por defecto el pensamiento no se publica. Los clientes pueden conservar reasoning_content en mensajes históricos de asistente, incluyendo llamadas a herramientas.

## Validación

```bash
npm ci
npm run typecheck
OPENAI_TEST_PYTHON=/tmp/ai-lab-openai-sdk/bin/python npm test
```

El proveedor simulado verifica cada capacidad, límites de entrada, prohibición de URLs remotas, selección de alternativas, rechazo de modelos incompatibles, salida JSON válida e inválida, argumentos de herramientas, historial, SDK oficial, cancelación y ausencia de ejecución de herramientas. Los smoke tests reales utilizan una imagen sintética y casos acotados, sin datos de usuarios, con las guardas de memoria descritas en PROGRESS.md.
