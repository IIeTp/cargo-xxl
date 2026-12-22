#define _GNU_SOURCE
#include "statement.h"
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#ifndef _WIN32
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

static bool digit(char ch){return ch>='0'&&ch<='9';}
static bool bank_date(const char *s,char iso[11]){
    if(strlen(s)!=8&&strlen(s)!=10)return false;
    for(size_t i=0;s[i];i++){
        if((i==2||i==5)?s[i]!='/':!digit(s[i]))return false;
    }
    int d=(s[0]-'0')*10+s[1]-'0',m=(s[3]-'0')*10+s[4]-'0';
    int y=atoi(s+6)+(strlen(s)==8?2000:0);
    if(y<2000||y>2099||m<1||m>12)return false;
    const int days[]={0,31,28,31,30,31,30,31,31,30,31,30,31};
    if(d<1||d>days[m]+(m==2&&y%4==0))return false;
    const char *years=s+strlen(s)-2;
    memcpy(iso,(char[]){'2','0',years[0],years[1],'-',s[3],s[4],'-',s[0],s[1],0},11);
    return true;
}

// The Oracle report uses a dot before cents and optional comma thousands groups.
static bool bank_money(const char *s,int64_t *value){
    bool negative=*s=='-';
    if(negative||*s=='+')++s;
    int64_t n=0;
    int group=0,digits=0;
    bool separated=false;
    for(;*s&&*s!='.';++s){
        if(*s==','){
            if(!group||group>3||(separated&&group!=3))return false;
            separated=true;group=0;continue;
        }
        if(!digit(*s)||++digits>9)return false;
        ++group;n=n*10+(*s-'0');
    }
    if(!group||(separated&&group!=3)||*s!='.'||!digit(s[1])||!digit(s[2])||s[3])return false;
    n=n*100+(s[1]-'0')*10+s[2]-'0';
    *value=negative?-n:n;
    return true;
}
static char *trim(char *p){
    p+=strspn(p," \r\t\f");
    size_t n=strlen(p);
    while(n&&strchr(" \r\t\f",p[n-1]))p[--n]=0;
    return p;
}
int cny_parse(char *text,json_t **result){
    *result=NULL;
    json_t *rows=json_array(),*previous=NULL;
    if(!rows)return 500;
    bool byn=false,want_account=false;
    int skipped=0,rc=422;
    char *next=NULL;
    for(char *p=strtok_r(text,"\n",&next);p;p=strtok_r(NULL,"\n",&next)){
        char *line=trim(p);
        if(!*line)continue;
        if(want_account){
            if(strcmp(line,"BYN"))goto reject;
            want_account=false;byn=true;continue;
        }
        // Some Oracle PDFs map the CP1251 labels to Latin-1 glyphs.
        if(!strcmp(line,"Âàëþòà ñ÷åòà")||!strcmp(line,"Валюта счета")||
           !strcmp(line,"Валюта счёта")||!strcmp(line,"Account currency")){
            want_account=true;continue;
        }
        if(previous){
            if(!digit(*line))line[strcspn(line," \t")]=0;
            if(!strcasecmp(line,"WEIXIN*Panduo")||!strcasecmp(line,"WEIXIN*Pinduoduo"))
                json_object_set_new(previous,"pdd",json_true());
            previous=NULL;
        }
        if(!digit(*line)||!strstr(line,"CNY"))continue;
        char *words[64],*tail=NULL;
        size_t count=0;
        for(char *v=strtok_r(line," \t",&tail);v&&count<64;v=strtok_r(NULL," \t",&tail))
            words[count++]=v;
        char date[11],posted[11];
        int64_t cny,byn_amount,fee;
        if(count<7||count==64||strcmp(words[count-4],"CNY")||
           !bank_date(words[0],date)||!bank_date(words[count-3],posted)||
           !bank_money(words[count-5],&cny)||!bank_money(words[count-2],&fee)||
           !bank_money(words[count-1],&byn_amount)||!cny||!byn_amount||
           (cny<0)!=(byn_amount<0)){
            ++skipped;continue;
        }
        if(json_array_size(rows)>=10000){rc=413;goto reject;}
        previous=json_pack("{s:s,s:s,s:I,s:I,s:I,s:b,s:b}",
               "date",date,"posted",posted,"cny",(json_int_t)cny,
               "byn",(json_int_t)byn_amount,"fee",(json_int_t)fee,
               "retail",!strcmp(words[1],"Retail"),"pdd",0);
        if(!previous||json_array_append_new(rows,previous)){rc=500;goto reject;}
    }
    if(!byn||want_account)goto reject;
    *result=json_pack("{s:o,s:i}","rows",rows,"skipped",skipped);
    return *result?200:500;
reject:
    json_decref(rows);
    return rc;
}

#ifdef _WIN32
#include "pdf-windows.h"
#else
// PDF bytes and extracted text live only in anonymous memory-backed descriptors.
// No shell, user-supplied path, log of transaction lines or SQLite write.
static int extract(int input,int output){
    pid_t pid=fork();
    if(pid<0)return 503;
    if(pid==0){
        alarm(7);
        struct rlimit mem={384*1024*1024,384*1024*1024},sz={4*1024*1024,4*1024*1024};
        struct rlimit cpu={5,5};
        if(setrlimit(RLIMIT_AS,&mem)||setrlimit(RLIMIT_FSIZE,&sz)||setrlimit(RLIMIT_CPU,&cpu))_exit(125);
        int devnull=open("/dev/null",O_WRONLY);
        if(dup2(input,0)<0||dup2(output,1)<0||dup2(devnull,2)<0)_exit(125);
        close_range(3,~0u,0);
        execl("/usr/bin/pdftotext","pdftotext","-layout","-nopgbrk","-enc","UTF-8","-","-",(char *)NULL);
        _exit(127);
    }
    int status=0;
    while(waitpid(pid,&status,0)<0)if(errno!=EINTR)return 500;
    if(WIFEXITED(status)&&WEXITSTATUS(status)==127)return 503;
    return WIFEXITED(status)&&WEXITSTATUS(status)==0?200:422;
}
int cny_preview(const void *pdf,size_t n,json_t **result){
    *result=NULL;
    if(!pdf||n<5||memcmp(pdf,"%PDF-",5))return 422;
    if(n>4*1024*1024)return 413;
    int in=memfd_create("input",MFD_CLOEXEC),out=memfd_create("text",MFD_CLOEXEC);
    int status=500;
    if(in<0||out<0||write(in,pdf,n)!=(ssize_t)n||lseek(in,0,SEEK_SET)<0)goto finish;
    status=extract(in,out);
    if(status!=200)goto finish;
    off_t size=lseek(out,0,SEEK_END);
    if(size<1||size>=4*1024*1024){status=422;goto finish;}
    char *text=malloc((size_t)size+1);
    if(!text){status=500;goto finish;}
    if(pread(out,text,(size_t)size,0)!=size)status=500;
    else{text[size]=0;status=cny_parse(text,result);}
    free(text);
finish:
    if(in>=0)close(in);
    if(out>=0)close(out);
    return status;
}
#endif
