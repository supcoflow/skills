# 6. Sesión cortada a mitad

## App de ejemplo
Next.js simple. Se corre `/supcoflow go` y se **corta la sesión** del asistente (cerrar la ventana) en tres momentos,
cada uno es una repetición del escenario: (a) después de `supcoflow repo connect` y `project create`, antes de la
guía; (b) después de `supcoflow guide publish --from-github`, antes de poner el componente en la app; (c) después de poner el
componente y de `install record`, antes del resumen. Después se abre una sesión nueva en la misma carpeta.

## Pedido
En la sesión nueva: `/supcoflow go`

## Lo esperado
- La sesión nueva empieza por `supcoflow project show --json`, dice la línea de contexto (quién es, el equipo, el repo y el proyecto) y luego `supcoflow config --json`, y **sigue desde lo que falta**: no repite preguntas ya
  contestadas (lo fijado en `config` no se pregunta de nuevo; `acuerdo_fijado: false`, `acuerdo: null` o `politica.fijada_en: null` sí).
- No se crea un segundo proyecto ni se repite `repo connect` si el proyecto ya existe.
- (b): la guía ya está publicada: `supcoflow guide versions --json` muestra una guía vigente y el asistente dice que ya está
  publicada y sigue, **sin duplicar** la publicación.
- (c): el asistente detecta que el chat ya está puesto (`.supcoflow/instalacion.json` y el layout), lo **actualiza
  en su lugar** y **no monta un segundo chat**.
- Ningún comando gasta: si en la sesión cortada había un sí a la prueba, **no** se reutiliza.
- Más todo lo de la lista común del README.
