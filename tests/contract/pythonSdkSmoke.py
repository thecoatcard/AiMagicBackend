import os
from openai import AuthenticationError, OpenAI, RateLimitError

base_url = os.environ["AIMAGIC_TEST_BASE_URL"]
api_key = os.environ["AIMAGIC_TEST_API_KEY"]
client = OpenAI(api_key=api_key, base_url=base_url, max_retries=0)

chat = client.chat.completions.create(
    model="aimagic-fast", messages=[{"role": "user", "content": "Hello"}]
)
assert chat.choices[0].message.content == "Hello from AiMagic."
assert chat.usage.prompt_tokens == 12

stream = client.chat.completions.create(
    model="aimagic-fast", messages=[{"role": "user", "content": "Hello"}], stream=True
)
assert "".join(chunk.choices[0].delta.content or "" for chunk in stream) == "Hello stream."

embedding = client.embeddings.create(model="aimagic-embed", input=["first", "second"])
assert [item.embedding for item in embedding.data] == [[0.1, 0.2], [1.1, 1.2]]
assert [item.id for item in client.models.list().data] == ["aimagic-fast", "aimagic-embed"]

try:
    client.chat.completions.create(
        model="aimagic-fast", messages=[{"role": "user", "content": "quota"}],
        extra_headers={"Idempotency-Key": "force-rate-limit"},
    )
except RateLimitError:
    pass
else:
    raise AssertionError("The Python SDK did not raise RateLimitError for HTTP 429")

bad_client = OpenAI(api_key="not-a-valid-key", base_url=base_url, max_retries=0)
try:
    bad_client.models.list()
except AuthenticationError:
    pass
else:
    raise AssertionError("The Python SDK did not raise AuthenticationError for HTTP 401")
