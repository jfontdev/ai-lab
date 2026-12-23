# Gateway 5.8 · Actualización y recuperación

## Preparación

Revisar el commit de release y dejar intacto `~/ai-lab-experiments/releases/4.4-6cdcdc7`. Confirmar la ruta activa con `systemctl show ai-backend -p BindReadOnlyPaths`. Comprobar la dirección LAN vigente, estado de Ollama, Docker, Qdrant y OpenWebUI, espacio libre y estado del firewall. La sesión 5.8 encontró `192.168.1.39` como IP actual, mientras que la configuración del backend aún usa `192.168.1.42`. El backend se reinicia por EADDRNOTAVAIL. Confirmar una dirección estable antes de emitir el certificado.

Crear un release separado a partir del commit revisado:

```bash
git worktree add --detach ~/ai-lab-experiments/releases/5.8-REVIEWED REVIEWED_COMMIT
cd ~/ai-lab-experiments/releases/5.8-REVIEWED
npm ci
npm run build
```

Usar Node 26.15.1 según `.nvmrc`. La CA existente puede emitir un certificado para la IP nueva mediante el siguiente comando. Se genera una nueva clave de servidor y se mantiene la CA pública y clave Bearer existentes. El directorio de salida debe ser nuevo y privado.

```bash
python3 ansible/maintenance/renewGatewayCertificate.py \
  --ca-bundle /private/original-ca-bundle --ip LAN_IPV4 --output /private/new-leaf-bundle
```

Verificar que el certificado CA es idéntico al activo, que la nueva hoja coincide con la clave y su SAN es la dirección LAN vigente. La clave CA y passphrase permanecen en la ubicación protegida original.

## Ventana de mantenimiento autorizada

El comando de actualización revisado agrupa los pasos siguientes y solicita sudo de forma interactiva en el terminal del propietario:

```bash
sudo python3 ansible/maintenance/deployGatewayRelease.py \
  --commit REVIEWED_COMMIT --ip LAN_IPV4 --leaf-bundle /private/new-leaf-bundle \
  --label release-5.8-REVIEWED --confirm-window
```

La herramienta verifica el commit detached, la CA, dirección, bind de datos, servicios y memoria, toma la copia verificada y ejecuta dos convergencias. Recupera la unidad anterior con la nueva dirección si falla la activación del gateway. Después comprueba autenticación y una inferencia E2B acotada, con guarda de memoria y temperatura. La conexión OpenWebUI queda lista para añadir desde la UI administrativa, según la preferencia del propietario.

1. Pausar actividad de usuarios, verificar `ollama ps` vacío y reservar espacio para la copia. Ejecutar `sudo python3 ansible/maintenance/backup.py --label release-5.8-REVIEWED --confirm-quiesce`. El script conserva imágenes, archivos de configuración (incluidos certificados y unidad anterior), datos de los contenedores, verifica SHA-256, archivos tar y SQLite, y devuelve los contenedores a su estado original. Anotar commit/ruta del release anterior y comprobar que el bind de Qdrant coincide con `/home/jordi/ai-stack/qdrant_storage`.
2. Si ha cambiado la IP, detener `ai-backend`, comparar la CA pública con `/etc/ai-lab/tls/ca.crt` y verificar la nueva hoja con `openssl verify -purpose sslserver -verify_ip LAN_IPV4 -CAfile ...`. Instalar solo `backend.crt` (0644, root) y `backend.key` (0600, root) con `install`. Mantener la CA y el token actuales. El almacén y copia privada de recuperación deben conservarse. La herramienta inicial `install_credentials.py` está diseñada para rechazar diferencias y no se usa para la renovación.
3. Aplicar las funciones de red y backend desde el release revisado. La política de red conserva interfaz y subred LAN vigentes; las tareas Docker de esta actualización no necesitan migrar Qdrant ni sustituir contenedores. El rol backend instala el JavaScript compilado y la CA pública en OpenWebUI si se activa esa opción.

```bash
cd ~/ai-lab-experiments/releases/5.8-REVIEWED/ansible
ANSIBLE_CONFIG=ansible.local.cfg ANSIBLE_BECOME_ASK_PASS=False \
  ansible-playbook -i inventory.local.yml playbook.yml --tags network,backend \
  -e backend_manage_repo=false \
  -e app_dir=/home/jordi/ai-lab-experiments/releases/5.8-REVIEWED \
  -e backend_openwebui_gateway_trust=true
```

Repetir exactamente la misma ejecución para verificar idempotencia. Dejar RAG deshabilitado hasta que se publique una biblioteca autorizada; habilitar llama.cpp solo con artefactos, identidad y credenciales ya provisionados según su documentación. En OpenWebUI añadir la conexión HTTPS OpenAI-compatible según [la guía de release](../docs/gateway-release.md) usando el token existente. Confirmar autenticación negativa, inventario, JSON y streaming desde un cliente LAN distinto, y probar una única inferencia E2B acotada con `ollama ps` y métricas del journal. Verificar no exposición de Ollama y Qdrant y conservar evidencia sin secretos. No publicar la clave API en argumentos de shell, logs ni Git.

## Rollback de una actualización del gateway

Si falla la verificación, detener el backend nuevo. Validar `SHA256SUMS` de la copia de mantenimiento y extraer `configuration.tar.gz` en un directorio de recuperación privado para inspeccionarlo. Restaurar **solo** la unidad `ai-backend.service` anterior a partir de esa copia, verificando los bind mounts al release 4.4 conservado. Si cambió la IP desde el release anterior, adaptar únicamente `Environment=HOST` de esa unidad recuperada a la IP vigente y conservar el certificado renovado al mismo CA, porque el certificado anterior no identifica la dirección nueva. Conservar el token, firewall y contenedores activos. Recargar systemd y arrancar la unidad recuperada. Verificar `/health` y `/chat` HTTPS autenticado. Desactivar la conexión nueva OpenAI-compatible en la administración de OpenWebUI si se añadió. La CA pública preservada puede permanecer en el contenedor. El rollback inicial `rollback.py` de 4.4 restaura una política anterior y no corresponde a esta actualización.

Si fuera necesario recuperar datos, inspeccionar primero las copias extraídas a rutas independientes. Mantener el contenedor `qdrant-pre-rebind` detenido y el bind original; no iniciar dos contenedores sobre el mismo almacenamiento. La restauración de datos requiere una decisión específica del propietario.
