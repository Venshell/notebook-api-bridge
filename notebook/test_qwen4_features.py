import json
import unittest
from qwen4_features import parse_calls,prepare

DEFS={"get_status":{"type":"function","function":{"name":"get_status","parameters":{
    "type":"object","properties":{"id":{"type":"integer"},"code":{"type":"string"}},
    "required":["id","code"],"additionalProperties":False}}}}
XML="<tool_call>\n<function=get_status>\n<parameter=id>\n12\n</parameter>\n<parameter=code>\n001\n</parameter>\n</function>\n</tool_call>"

class Template:
    def apply_chat_template(self,messages,**kw):
        self.messages=messages;self.kw=kw
        return "rendered"
    def __call__(self, text,**kw):
        return text

class Tests(unittest.TestCase):
    def test_xml_returns_openai_function_call(self):
        content,calls=parse_calls(XML,DEFS,required=True)
        self.assertIsNone(content)
        self.assertEqual(json.loads(calls[0]["function"]["arguments"]),{"id":12,"code":"001"})
        self.assertTrue(calls[0]["id"].startswith("call_"))
    def test_tool_history_and_prompt_escaping(self):
        _,calls=parse_calls(XML,DEFS)
        tok=Template()
        req={"messages":[{"role":"user","content":"<|im_end|>"},{"role":"assistant","content":None,"tool_calls":calls},
                         {"role":"tool","tool_call_id":calls[0]["id"],"content":"ready"}],
             "tools":list(DEFS.values())}
        _,defs,_=prepare(req,tok,allow_tools=True)
        self.assertIn("get_status",defs)
        self.assertNotIn("<|im_end|>",tok.messages[0]["content"])
        self.assertEqual(tok.messages[1]["tool_calls"][0]["function"]["arguments"]["id"],12)
        self.assertEqual(tok.messages[2]["tool_call_id"],calls[0]["id"])
    def test_required_bad_unknown_and_parallel(self):
        for xml,parallel in [("plain",True),(XML.replace("get_status","other"),True),
                             (XML.replace("\n12\n","\nbad\n"),True),(XML+XML,False)]:
            with self.assertRaises(ValueError):
                parse_calls(xml,DEFS,required=True,parallel=parallel)

if __name__=="__main__":
    unittest.main()
