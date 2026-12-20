{{/* Common helpers. Every workload is built from the same few building blocks. */}}
{{- define "fg.fullname" -}}
{{- printf "%s-%s" .root.Release.Name .name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "fg.labels" -}}
app.kubernetes.io/name: flowgate
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .name }}
app.kubernetes.io/part-of: flowgate
app.kubernetes.io/version: {{ .root.Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version }}
{{- end -}}

{{- define "fg.selector" -}}
app.kubernetes.io/name: flowgate
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .name }}
{{- end -}}

{{/* image: <registry>/<repository>:<tag>. Per-component tag wins over global.imageTag. */}}
{{- define "fg.image" -}}
{{- $c := index .root.Values .key -}}
{{- printf "%s/%s:%s" .root.Values.global.imageRegistry $c.image.repository (default .root.Values.global.imageTag $c.image.tag) -}}
{{- end -}}

{{/* Restricted pod security context: non-root, seccomp RuntimeDefault. */}}
{{- define "fg.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: {{ .uid }}
runAsGroup: {{ .uid }}
fsGroup: {{ .uid }}
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{- define "fg.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: ["ALL"]
{{- end -}}

{{/*
Scheduling block. Data-plane workloads (front-api, flow-controller) use the dedicated, pre-provisioned node pool
(global.dataPlane.*) and spread over the failure domains with global.topologyKey (D16 open: rack/hall/zone label).
*/}}
{{- define "fg.scheduling" -}}
{{- $c := index .root.Values .key -}}
{{- $dp := and (default false $c.dataPlane) .root.Values.global.dataPlane.enabled -}}
{{- $ns := $c.nodeSelector | default (ternary .root.Values.global.dataPlane.nodeSelector (dict) $dp) -}}
{{- $tol := $c.tolerations | default (ternary .root.Values.global.dataPlane.tolerations (list) $dp) -}}
{{- with $ns }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $tol }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- if .root.Values.global.topologyKey }}
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: {{ .root.Values.global.topologyKey | quote }}
    whenUnsatisfiable: {{ .root.Values.global.topologySpreadPolicy }}
    labelSelector:
      matchLabels:
        {{- include "fg.selector" . | nindent 8 }}
  # also spread across nodes inside a failure domain
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: ScheduleAnyway
    labelSelector:
      matchLabels:
        {{- include "fg.selector" . | nindent 8 }}
{{- end }}
{{- end -}}

{{/* envFrom: the component ConfigMap plus its (ExternalSecret-managed) Secret. */}}
{{- define "fg.envFrom" -}}
- configMapRef:
    name: {{ include "fg.fullname" . }}
{{- if (index .root.Values .key).secret.enabled }}
- secretRef:
    name: {{ include "fg.fullname" . }}
{{- end }}
{{- end -}}

{{- define "fg.imagePullSecrets" -}}
{{- with .Values.global.imagePullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{/*
The component table. `uid` is the numeric user the image runs as; `portEnv` is the env var the service reads its
listen port from; `probe` paths: liveness / readiness.
*/}}
{{- define "fg.components" -}}
- {key: frontApi, name: front-api, uid: 10001, portEnv: FRONT_PORT, live: /healthz, ready: /readyz, tmp: false}
- {key: flowController, name: flow-controller, uid: 10001, portEnv: CONTROLLER_PORT, live: /healthz, ready: /healthz, tmp: false}
- {key: eventBridge, name: event-bridge, uid: 10001, portEnv: EVENT_BRIDGE_PORT, live: /healthz, ready: /readyz, tmp: false}
- {key: adminApi, name: admin-api, uid: 10001, portEnv: ADMIN_PORT, live: /healthz, ready: /healthz, tmp: true}
- {key: queuePage, name: queue-page, uid: 101, portEnv: "", live: /healthz, ready: /healthz, tmp: true}
- {key: admin, name: admin, uid: 101, portEnv: "", live: /healthz, ready: /healthz, tmp: true}
{{- end -}}
