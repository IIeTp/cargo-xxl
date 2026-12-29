#include "statement.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static size_t remaining;
static void *fail_once(size_t n){
    return remaining&&!--remaining?NULL:malloc(n);
}
static void check_memory(void){
    static const char source[]="Валюта счета: BYN\n"
        "29.02.2024 09:00:00 Retail CHN ALP*Taobao -12.00 CNY 01.03.2024 0.00 -6.00\n"
        "29.02.2024 09:00:00 Retail CHN 1688.com -10.00 USD 01.03.2024 0.00 -30.00\n"
        "29.02.2024 09:00:00 Retail CHN WEIXIN*Panduo -10.00 CNY 01.03.2024 0.00 -5.00\n";
    char input[sizeof source];
    json_t *expected=NULL;
    assert(cny_parse(memcpy(input,source,sizeof source),&expected)==200);
    assert(json_array_size(json_object_get(expected,"rows"))==3);
    size_t i=0;
    do{
        json_t *out=NULL;
        remaining=++i;
        json_set_alloc_funcs(fail_once,free);
        int rc=cny_parse(memcpy(input,source,sizeof source),&out);
        json_set_alloc_funcs(malloc,free);
        assert((rc==500&&!out)||(rc==200&&json_equal(expected,out)));
        json_decref(out);
    }while(!remaining);
    json_decref(expected);
}

static json_t *row(json_t *data,size_t i){
    return json_array_get(json_object_get(data,"rows"),i);
}
int main(void){
    char input[]="Валюта счета\n BYN\n"
      "29/02/24 Retail CHN Test -1,234.50 CNY 01/03/24 0.00 -450.25\n  WEIXIN*Panduo platfo\n"
      "01/03/24 Retail CHN Test -3.50 USD 01/03/24 0.00 -12.02\n"
      "01/03/24 Retail BY -12.02 BYN 01/03/24 0.00 -12.02\n"
      "01/03/24 Credit CHN Test +1.88 CNY 04/03/24 0.00 +0.84\nWEIXIN*Panduo platform\n"
      "01/03/24 Retail CHN Test -1.88 CNY 04/03/24 0.00 -0.84\nWEIXIN*PanduoOther\n"
      "01/03/2024 Retail CHN Test -1.88 CNY 04/03/2024 0.00 -0.84\n"
      "01/03/24 Retail CHN Test -1.88 CNY 04/03/24 0.00 -0.84\nWEIXIN*Pinduoduo\n"
      "01/03/24 Retail CHN Test -2.01 CNY 04/03/24 0.00 0.84\n"
      "29/02/25 Retail CHN Test -2.01 CNY 04/03/25 0.00 -0.84\n"
      "01/03/24 Retail CHN Test -2.015 CNY 04/03/24 0.00 -0.84\n";
    json_t *data=NULL;
    assert(cny_parse(input,&data)==200);
    assert(json_array_size(json_object_get(data,"rows"))==5);
    assert(json_integer_value(json_object_get(data,"skipped"))==3);
    assert(!strcmp(json_string_value(json_object_get(row(data,0),"date")),"2024-02-29"));
    assert(!strcmp(json_string_value(json_object_get(row(data,0),"posted")),"2024-03-01"));
    assert(json_integer_value(json_object_get(row(data,0),"cny"))==-123450);
    assert(json_integer_value(json_object_get(row(data,0),"byn"))==-45025);
    assert(json_is_true(json_object_get(row(data,0),"pdd")));
    assert(json_is_false(json_object_get(row(data,1),"retail")));
    assert(json_integer_value(json_object_get(row(data,1),"byn"))==84);
    assert(json_is_false(json_object_get(row(data,2),"pdd")));
    assert(json_is_false(json_object_get(row(data,3),"pdd")));
    assert(json_is_true(json_object_get(row(data,4),"pdd")));
    json_decref(data);
    char timed[]="Валюта контракта BYN\nВалюта счета: BYN             Начальный баланс: 0.00\n"
      "29.02.2024 00:01:02 Retail CHN Test WEIXIN*Panduo platform -1 234.50 CNY 01.03.2024 0.00 -450.25\n"
      "28.02.2024 23:59:59 Credit CHN Test WEIXIN*Pinduoduo 790.00 CNY 01.03.2024 0.00 345.00\n"
      "28.02.2024 09:59:59 Retail CHN Test WEIXIN*PanduoOther -7.20 CNY 01.03.2024 0.50 -3.00\n"
      "28.02.2024 01:40:00 Retail CHN Test WEIXIN*Panduo -3 200.00 CNY 01.03.2024 0.00 -1 400.00\n"
      "28.02.2024 01:40:00 Retail CHN Test WEIXIN*Panduo -13.00 USD 01.03.2024 0.00 -41.20\n"
      "28.02.2024 24:00:00 Retail CHN Test -1.88 CNY 01.03.2024 0.00 -0.84\n"
      "28.02.2024 09:61:01 Retail CHN Test -1.88 CNY 01.03.2024 0.00 -0.84\n"
      "28.02.2024 Retail CHN Test -1.88 CNY 01.03.2024 0.00 -0.84\n"
      "29.02.2025 09:45:15 Retail CHN Test -1.88 CNY 01.03.2025 0.00 -0.84\n"
      "28.02.2024 09:45:15 Retail CHN Test -1.88 CNY 01/03.2024 0.00 -0.84\n";
    assert(cny_parse(timed,&data)==200);
    assert(json_array_size(json_object_get(data,"rows"))==4);
    assert(json_integer_value(json_object_get(data,"skipped"))==5);
    assert(!strcmp(json_string_value(json_object_get(row(data,0),"date")),"2024-02-29"));
    assert(!strcmp(json_string_value(json_object_get(row(data,0),"posted")),"2024-03-01"));
    assert(json_integer_value(json_object_get(row(data,0),"cny"))==-123450);
    assert(json_is_true(json_object_get(row(data,0),"retail")));
    assert(json_is_true(json_object_get(row(data,0),"pdd")));
    assert(json_is_true(json_object_get(row(data,1),"pdd")));
    assert(json_is_false(json_object_get(row(data,1),"retail")));
    assert(json_integer_value(json_object_get(row(data,1),"byn"))==34500);
    assert(json_is_false(json_object_get(row(data,2),"pdd")));
    assert(json_integer_value(json_object_get(row(data,2),"fee"))==50);
    assert(json_integer_value(json_object_get(row(data,3),"byn"))==-140000);
    json_decref(data);
    char stores[]="Account currency: BYN\n"
      "04.05.2025 00:00:00 Retail CHN City WEIXIN*Taobao platform -24.55 CNY 06.05.2025 0.00 -10.57\n"
      "03.05.2025 00:00:00 Retail LUX City 1688.com -9.70 USD 05.05.2025 0.00 -31.23\n"
      "03.05.2025 00:00:00 Retail LUX City 1688.com.other -9.70 USD 05.05.2025 0.00 -31.23\n"
      "03.05.2025 00:00:00 Retail CHN City WEIXIN*TaobaoFake -1.00 CNY 05.05.2025 0.00 -0.45\n"
      "03/05/25 Retail LUX City -1.20 USD 05/05/25 0.00 -3.70\n1688.COM\n"
      "03/05/25 Credit CHN City 1.00 CNY 05/05/25 0.00 0.40\nWEIXIN*Taobao platform\n"
      "03.05.2025 00:00:00 Retail CHN City ALP*Dewu -13.07 CNY 05.05.2025 0.00 -5.60\n"
      "03/05/25 Credit CHN City 1.50 CNY 05/05/25 0.00 0.60\nWEIXIN*DEWU\n"
      "03.05.2025 00:00:00 Retail CHN City ALP*DewuOther -1.50 CNY 05.05.2025 0.00 -0.60\n"
      "03.05.2025 00:00:00 Retail CHN City ALP*Dewu -1.50 USD 05.05.2025 0.00 -4.60\n";
    assert(cny_parse(stores,&data)==200);
    assert(json_array_size(json_object_get(data,"rows"))==8);
    assert(json_integer_value(json_object_get(data,"skipped"))==0);
    assert(!strcmp(json_string_value(json_object_get(row(data,0),"market")),"taobao"));
    assert(!strcmp(json_string_value(json_object_get(row(data,1),"market")),"1688"));
    assert(json_integer_value(json_object_get(row(data,1),"usd"))==-970);
    assert(!json_object_get(row(data,1),"cny"));
    assert(!json_object_get(row(data,2),"market"));
    assert(json_integer_value(json_object_get(row(data,3),"usd"))==-120);
    assert(!strcmp(json_string_value(json_object_get(row(data,4),"market")),"taobao"));
    assert(!strcmp(json_string_value(json_object_get(row(data,5),"market")),"dewu"));
    assert(!strcmp(json_string_value(json_object_get(row(data,6),"market")),"dewu"));
    assert(!json_object_get(row(data,7),"market"));
    json_decref(data);
    char other[]="Валюта контракта BYN\nВалюта счёта: USD      Начальный баланс: 1.00\n";
    char suffix[]="Валюта счета: BYNX\n",mixed[]="Валюта счета: BYN\nВалюта счета: EUR\n";
    assert(cny_parse(other,&data)==422&&!data);
    assert(cny_parse(suffix,&data)==422&&!data);
    assert(cny_parse(mixed,&data)==422&&!data);
    char foreign[]="Валюта счёта\n USD\n",no_account[]="Unknown\n";
    assert(cny_parse(foreign,&data)==422&&!data);
    assert(cny_parse(no_account,&data)==422&&!data);
    assert(cny_preview("wrong",5,&data)==422&&!data);
    check_memory();
    puts("CNY parsing, dates, currency, fee fields, signs and duplicate preservation passed");
}
