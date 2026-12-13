DELETE FROM settings WHERE key IN ('cfg.ai_enabled','cfg.ai_provider','cfg.ai_model','cfg.ai_prompt',
  'cfg.anthropic_api_key','cfg.openai_api_key','cfg.gemini_api_key','cfg.openai_compat_api_key',
  'cfg.ollama_url','cfg.openai_compat_base_url');
