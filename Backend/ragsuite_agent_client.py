#ragsuite_agent_client.py
import requests
import json
import logging
import os
import re
import threading
import time
import uuid
from urllib.parse import urlsplit

from flask import Blueprint, Response, jsonify, request, stream_with_context

from config import Config

logger = logging.getLogger(__name__)

SOURCE_NOTE = re.compile(r"^(?:\s*Data fetching from the source:[^\n]*\n)+\s*")
ragsuite_agent_bp = Blueprint("ragsuite_agent", __name__)


@ragsuite_agent_bp.route('/api/eligible_models', methods=['GET'])
def get_eligible_models():
    """Proxy RAGSUITE's eligible-models list so the frontend can show a model picker."""
    ragsuite_base = Config.RAGSUITE_ENDPOINT.rsplit('/', 2)[0]
    url = f"{ragsuite_base}/api/eligible_models"
    try:
        resp = requests.get(url, headers={"Content-Type": "application/json"}, timeout=10)
        resp.raise_for_status()
        data = resp.json()
        if data and "free" in data and "subscription" in data:
            return jsonify(data), 200
        raise ValueError("Invalid data structure from RAGSUITE /api/eligible_models.")
    except requests.exceptions.RequestException as e:
        logger.error("Failed to fetch eligible models: %s", e)
        return jsonify({"error": str(e)}), 502
    except ValueError as e:
        logger.error("Eligible models response invalid: %s", e)
        return jsonify({"error": str(e)}), 502


@ragsuite_agent_bp.route('/api/models/load', methods=['POST'])
def load_model():
    """Load a model in RAGSUITE and update the backend's LLM client to use it."""
    body = request.get_json(silent=True) or {}
    model_id = body.get("model_id", "")
    vendor = body.get("vendor", "")
    supports_vision = body.get("supports_vision", False)

    if not model_id:
        return jsonify({"error": "model_id is required."}), 400

    ragsuite_base = Config.RAGSUITE_ENDPOINT.rsplit('/', 2)[0]
    url = f"{ragsuite_base}/model-info/load"
    payload = {"model_id": model_id, "vendor": vendor, "supports_vision": supports_vision}

    try:
        resp = requests.post(url, json=payload, timeout=30)
        resp.raise_for_status()
        data = resp.json()

        # Import lazily because the extraction service imports this client module.
        from services.template_extraction_service import get_llm_client
        client = get_llm_client()
        client.model_id = model_id
        logger.info("Model loaded in RAGSUITE and LLM client updated: %s", model_id)

        return jsonify(data), 200
    except requests.exceptions.RequestException as e:
        logger.error("Failed to load model in RAGSUITE: %s", e)
        return jsonify({"error": str(e)}), 502

# Sarvam Saaras speech-to-text (via RAGSUITE) -------------------------------------------

# Languages Saaras accepts as language_code; anything else is auto-detected.
SARVAM_LANGUAGES = {
    "en-IN", "hi-IN", "bn-IN", "gu-IN", "kn-IN", "ml-IN", "mr-IN", "od-IN",
    "pa-IN", "ta-IN", "te-IN",
}


def _sarvam_language(language):
    """Sarvam language_code for a BCP-47 tag; English variants map to en-IN, others auto-detect."""
    if language in SARVAM_LANGUAGES:
        return language
    return "en-IN" if language.lower().startswith("en") else None


def _stt_models(base, preferred=""):
    """Speech-to-text model ids offered by RAGSUITE's /api/eligible_models (Sarvam, not exceeded,
    with seconds left), `preferred` first if given, then the rest by most remaining quota."""
    resp = requests.get(f"{base}/api/eligible_models", timeout=10)
    resp.raise_for_status()
    data = resp.json()
    models = [m for tier in ("free", "subscription") for m in data.get(tier) or []
              if m.get("speech-to-text") and not m.get("exceeded")
              and m.get("model_vendor", "").lower() == "sarvam"
              and (m.get("seconds_remaining") or 0) > 0]
    models.sort(key=lambda m: m.get("seconds_remaining", 0), reverse=True)
    ids = [m["model_id"] for m in models]
    return [preferred] + [i for i in ids if i != preferred] if preferred else ids


@ragsuite_agent_bp.route('/api/speech/transcribe', methods=['POST'])
def transcribe_speech():
    """Transcribe one short audio clip (<= 30 s) with Sarvam Saaras through RAGSUITE."""
    audio = request.files.get("file")
    if audio is None:
        return jsonify({"error": "Audio file is required (multipart field 'file')."}), 400
    language = request.form.get("language", "")
    language_code = _sarvam_language(language)

    ragsuite_base = Config.RAGSUITE_ENDPOINT.rsplit('/', 2)[0]
    try:
        models = _stt_models(ragsuite_base, request.form.get("model", ""))
    except (requests.exceptions.RequestException, ValueError) as e:
        logger.error("Could not list RAGSUITE speech-to-text models: %s", e)
        return jsonify({"error": "Could not reach RAGSUITE. Open the RAGSUITE app and try again."}), 502
    if not models:
        return jsonify({"error": "No Sarvam speech-to-text model with remaining quota in RAGSUITE."}), 502

    audio_bytes = audio.read()
    last_error = "Transcription failed."
    for model in models:
        data = {"model": model, "mode": "transcribe"}
        if language_code:
            data["language_code"] = language_code
        try:
            resp = requests.post(
                f"{ragsuite_base}/api/sarvam/speech-to-text/",
                files={"file": (audio.filename or "audio.wav", audio_bytes, audio.mimetype or "audio/wav")},
                data=data, timeout=60)
        except requests.exceptions.RequestException as e:
            logger.error("RAGSUITE speech-to-text request failed: %s", e)
            return jsonify({"error": "Could not reach RAGSUITE. Open the RAGSUITE app and try again."}), 502
        if resp.ok:
            return jsonify({"transcript": (resp.json().get("transcript") or "").strip(), "model": model}), 200
        try:
            last_error = resp.json().get("error") or last_error
        except ValueError:
            pass
        logger.warning("Speech-to-text with %s failed (%s): %s", model, resp.status_code, last_error)
        if resp.status_code not in (402, 429):  # quota problems try the next model; others won't improve
            break
    return jsonify({"error": last_error}), 502


# Live (streaming) speech-to-text: thin proxies to RAGSUITE's /api/sarvam/live-stt/* routes.

def _live_base():
    return Config.RAGSUITE_ENDPOINT.rsplit('/', 2)[0] + "/api/sarvam/live-stt"


def _ragsuite_unreachable(e):
    logger.error("RAGSUITE live speech-to-text request failed: %s", e)
    return jsonify({"error": "Could not reach RAGSUITE. Open the RAGSUITE app and try again."}), 502


# Live sessions started here whose event stream is already open (it must be read at once or
# RAGSUITE drops the session); the frontend's /events request picks it up from here.
_live_streams = {}
_live_streams_lock = threading.Lock()
UNCLAIMED_STREAM_TTL = 30  # seconds


def _open_live_session(payload):
    """
    Start a RAGSUITE live session and read its events until it has begun.
    Returns (session_id, upstream, lines, early_events) or raises _LiveStartError.
    """
    resp = requests.post(f"{_live_base()}/start", json=payload, timeout=15)
    body = resp.json() if resp.content else {}
    if not resp.ok or not body.get("session_id"):
        raise _LiveStartError(body.get("error") or f"RAGSUITE returned {resp.status_code}", resp.status_code)
    session_id = body["session_id"]
    upstream = requests.get(f"{_live_base()}/{session_id}/events", stream=True, timeout=(10, 300))
    lines = upstream.iter_lines()
    early = []
    for line in lines:
        if not line:
            continue
        early.append(line)
        event = json.loads(line)
        if event.get("event") == "session.begin":
            return session_id, upstream, lines, early
        if event.get("event") == "error" and event.get("is_fatal"):
            upstream.close()
            raise _LiveStartError(event.get("message") or "Live session failed",
                                  event.get("status_code") or 502, event.get("code"))
    upstream.close()
    raise _LiveStartError("Live session ended before it began", 502)


class _LiveStartError(Exception):
    def __init__(self, message, status=502, code=None):
        super().__init__(message)
        self.status = status
        self.code = code


def _drop_unclaimed_streams():
    now = time.time()
    with _live_streams_lock:
        stale = [sid for sid, s in _live_streams.items() if now - s["opened"] > UNCLAIMED_STREAM_TTL]
        for sid in stale:
            stream = _live_streams.pop(sid)
            stream["upstream"].close()
            try:
                requests.post(f"{_live_base()}/{sid}/stop", timeout=5)
            except requests.exceptions.RequestException:
                pass


@ragsuite_agent_bp.route('/api/speech/live/start', methods=['POST'])
def live_speech_start():
    """
    Start a live session. With "model" that model is used; without it the speech-to-text models
    RAGSUITE lists are tried, most remaining quota first, until one starts (not every model can
    stream, and that is only known by trying).
    """
    body = request.get_json(silent=True) or {}
    _drop_unclaimed_streams()
    ragsuite_base = Config.RAGSUITE_ENDPOINT.rsplit('/', 2)[0]
    requested = body.get("model") or ""
    if requested:
        candidates = [requested]
    else:
        try:
            candidates = _stt_models(ragsuite_base)
        except (requests.exceptions.RequestException, ValueError) as e:
            return _ragsuite_unreachable(e)
        if not candidates:
            return jsonify({"error": "No Sarvam speech-to-text model with remaining quota in RAGSUITE."}), 402

    payload = {
        "language_code": _sarvam_language(body.get("language", "")) or "auto",
        "encoding": "linear16",
        "sample_rate": 16000,
    }
    last_error = _LiveStartError("No speech-to-text model could start a live session.", 502)
    for model in candidates:
        try:
            session_id, upstream, lines, early = _open_live_session({**payload, "model": model})
        except requests.exceptions.RequestException as e:
            return _ragsuite_unreachable(e)
        except (ValueError, _LiveStartError) as e:
            last_error = e if isinstance(e, _LiveStartError) else _LiveStartError(str(e))
            logger.info("Live speech-to-text with %s unavailable: %s", model, e)
            if last_error.code not in (None, "insufficient_quota", "invalid_config") and last_error.status not in (400, 402, 429):
                break
            continue
        with _live_streams_lock:
            _live_streams[session_id] = {"upstream": upstream, "lines": lines, "early": early, "opened": time.time()}
        logger.info("Live speech-to-text session %s started with %s", session_id, model)
        return jsonify({"session_id": session_id, "model": model}), 200
    return jsonify({"error": str(last_error), "code": last_error.code}), last_error.status


@ragsuite_agent_bp.route('/api/speech/live/<session_id>/events', methods=['GET'])
def live_speech_events(session_id):
    with _live_streams_lock:
        stream = _live_streams.pop(session_id, None)
    if stream is None:
        return jsonify({"error": "Unknown or finished session"}), 404
    upstream = stream["upstream"]

    def relay():
        try:
            for line in stream["early"]:
                yield line + b"\n"
            for line in stream["lines"]:
                if line:
                    yield line + b"\n"
        except requests.exceptions.RequestException as e:
            logger.error("Live speech event stream broke: %s", e)
            yield (json.dumps({"event": "error", "code": "stream_broken", "is_fatal": True,
                               "message": "Lost connection to RAGSUITE."}) + "\n").encode()
        finally:
            upstream.close()

    return Response(stream_with_context(relay()), status=200,
                    content_type="text/plain", headers={"X-Accel-Buffering": "no", "Cache-Control": "no-cache"})


@ragsuite_agent_bp.route('/api/speech/live/<session_id>/audio', methods=['POST'])
def live_speech_audio(session_id):
    try:
        resp = requests.post(f"{_live_base()}/{session_id}/audio", data=request.get_data(),
                             headers={"Content-Type": "application/octet-stream"}, timeout=15)
    except requests.exceptions.RequestException as e:
        return _ragsuite_unreachable(e)
    return Response(resp.content, status=resp.status_code, content_type="application/json")


@ragsuite_agent_bp.route('/api/speech/live/<session_id>/<action>', methods=['POST'])
def live_speech_control(session_id, action):
    if action not in ("end", "stop"):
        return jsonify({"error": "Unknown action"}), 404
    try:
        resp = requests.post(f"{_live_base()}/{session_id}/{action}", timeout=15)
    except requests.exceptions.RequestException as e:
        return _ragsuite_unreachable(e)
    return Response(resp.content, status=resp.status_code, content_type="application/json")


class RagsuiteAgentClient:
    def __init__(self, endpoint="http://localhost:5641/query-data/HOME"):
        self.endpoint = endpoint

    def authenticate(self, *args, **kwargs):
        """Mock authenticate method since old callers invoke it."""
        return True

    def query_llm(self, messages, **kwargs):
        payload = {
            "prompt": messages,
            "n_ctx": kwargs.get("n_ctx", 1000000),
            "temperature": kwargs.get("temperature", 0.2),
            "top_k": kwargs.get("top_k", 40),
            "top_p": kwargs.get("top_p", 0.9),
            "repeat_penalty": kwargs.get("repeat_penalty", 1.2),
            "directory_path": kwargs.get("directory_path", ""),
            "current_files": kwargs.get("current_files", {}),
            "chat_index": kwargs.get("chat_index", str(uuid.uuid4())),
            "isWebSearch": kwargs.get("isWebSearch", False),
            "deepthink_response": kwargs.get("deepthink_response", ""),
            "web_search_results": kwargs.get("web_search_results", ""),
            "exclude_folders": kwargs.get("exclude_folders", ""),
            "storage_type": kwargs.get("storage_type", "local"),
            "cloud_index_data": kwargs.get("cloud_index_data", {}),
            "masking_status": kwargs.get("masking_status", False),
        }

        try:
            response = requests.post(self.endpoint, json=payload, stream=True, timeout=300)
            response.raise_for_status()

            full_text = ""
            for line in response.iter_lines():
                if not line:
                    continue
                try:
                    decoded_line = line.decode('utf-8')
                    data = json.loads(decoded_line)
                    if data.get("type") == "text":
                        full_text += data.get("text", "")
                except json.JSONDecodeError:
                    continue

            return full_text
        except requests.exceptions.RequestException as e:
            error = {"error": str(e)}
            if isinstance(e, requests.exceptions.ConnectionError):
                error["error"] = (f"Connection error -  "
                                  "Open the RAGSUITE app and try again")
            elif isinstance(e, requests.exceptions.Timeout):
                error["error"] = "Timeout - RAGSUITE took too long to respond"
            # Prefer RAGSUITE's own message (e.g. "Model not loaded...") over "400 Client Error"
            if e.response is not None:
                error["status_code"] = e.response.status_code
                try:
                    body = e.response.json()
                    if isinstance(body, dict) and body.get("error"):
                        error["error"] = str(body["error"])
                except ValueError:
                    pass
            return error


class RagsuiteCompatClient(RagsuiteAgentClient):
    """
    RAGSUITE client for template structure extraction: query_llm(messages, ...)
    and query_with_image(messages, image_paths, ...) returning {"content": ...}
    or {"error": ...}.

    RAGSUITE answers only after a model has been loaded (the "Select AI Model"
    step of its UI). When it reports that none is loaded and `model_id` is set,
    that model is loaded the same way the UI does it and the query is retried once.
    """

    # RAGSUITE needs no credentials
    is_configured = True

    # RAGSUITE ignores max_tokens and stops answers at about 4k tokens; pretty-printed JSON
    # for a long template does not fit in that, minified JSON does
    OUTPUT_NOTE = "Output the JSON minified on a single line (no indentation or line breaks)."

    def __init__(self, endpoint="http://localhost:5641/query-data/HOME", model_id=""):
        super().__init__(endpoint)
        self.model_id = model_id
        parts = urlsplit(endpoint)
        self.base_url = f"{parts.scheme}://{parts.netloc}"

    @classmethod
    def _fold_system(cls, messages):
        """RAGSUITE ignores system messages, so put their text at the start of the first user message."""
        system = "\n\n".join([m["content"] for m in messages
                              if m.get("role") == "system" and isinstance(m.get("content"), str)]
                             + [cls.OUTPUT_NOTE])
        rest = [dict(m) for m in messages if m.get("role") != "system"]
        if system:
            first_user = next((m for m in rest if m.get("role") == "user" and isinstance(m.get("content"), str)), None)
            if first_user is None:
                rest.insert(0, {"role": "user", "content": system})
            else:
                first_user["content"] = system + "\n\n" + first_user["content"]
        return rest

    def query_llm(self, *args, **kwargs):
        # Support query_llm(messages, **kwargs)
        # or legacy query_llm(provider, model, messages, **kwargs)
        if len(args) == 1:
            messages = args[0]
        elif len(args) >= 3:
            messages = args[2]
        else:
            messages = kwargs.pop("messages", None) or (args[0] if args else [])
        kwargs.pop("provider", None)
        kwargs.pop("model", None)
        kwargs.pop("stream", None)
        kwargs.pop("complexity_score", None)

        messages = self._fold_system(messages)
        result = super().query_llm(messages, **kwargs)
        if isinstance(result, dict) and "model not loaded" in result.get("error", "").lower():
            load_error = self.load_model()
            if load_error:
                return {"error": load_error}
            result = super().query_llm(messages, **kwargs)
        if isinstance(result, dict):
            return result
        return {"content": result}

    def load_model(self):
        """Load `model_id` in RAGSUITE. Returns None on success, else an error message."""
        if not self.model_id:
            return (f"RAGSUITE has no model loaded. Select an AI model in RAGSUITE ({self.base_url}) "
                    "or set RAGSUITE_MODEL_ID in Backend/.env")
        try:
            eligible = requests.get(f"{self.base_url}/api/eligible_models", timeout=30)
            eligible.raise_for_status()
            data = eligible.json()
            models = [m for tier in ("free", "subscription") for m in data.get(tier) or []]
            match = next((m for m in models if m.get("model_id") == self.model_id), None)
            if match is None:
                available = ", ".join(m.get("model_id", "?") for m in models)
                return f"RAGSUITE model '{self.model_id}' is not available. Available: {available}"
            if match.get("exceeded"):
                return f"RAGSUITE usage limit reached for model '{self.model_id}'"
            logger.info("Loading RAGSUITE model %s", self.model_id)
            response = requests.post(f"{self.base_url}/model-info/load", json={
                "model_id": self.model_id,
                "vendor": match.get("provider"),
                "supports_vision": match.get("supports_vision", False),
            }, timeout=300)
            response.raise_for_status()
            return None
        except (requests.exceptions.RequestException, ValueError, AttributeError) as e:
            return f"RAGSUITE could not load model '{self.model_id}': {e}"

    def query_with_image(self, *args, **kwargs):
        """
        Same as query_llm, with page images attached the way RAGSUITE's chat attaches files:
        their absolute paths under current_files[chat_index]["RAGSUITE_CACHE"], read by RAGSUITE
        from disk (it runs on this machine). The files must exist until the call returns.
        Supports query_with_image(messages, image_paths, ...) or legacy
        query_with_image(provider, model, messages, image_paths, ...).
        """
        if len(args) >= 4:
            messages = args[2]
            image_paths = args[3]
        elif len(args) == 2:
            messages = args[0]
            image_paths = args[1]
        else:
            messages = kwargs.pop("messages", args[0] if len(args) > 0 else [])
            image_paths = kwargs.pop("image_paths", args[1] if len(args) > 1 else [])
        kwargs.pop("provider", None)
        kwargs.pop("model", None)
        kwargs.pop("stream", None)
        kwargs.pop("complexity_score", None)

        chat_index = str(uuid.uuid4())  # a fresh chat, so no other attachments ride along
        kwargs["chat_index"] = chat_index
        kwargs["current_files"] = {
            chat_index: {"RAGSUITE_CACHE": [os.path.abspath(path) for path in image_paths]}}
        result = self.query_llm(messages, **kwargs)
        if isinstance(result.get("content"), str):
            # RAGSUITE starts the answer with a "Data fetching from the source: <path>" line per file
            result["content"] = SOURCE_NOTE.sub("", result["content"])
        return result
