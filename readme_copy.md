# 迭代环境名称：
trial

# 评测环境进入：

source /Users/mynela.miao/Desktop/test_frame/trial/bin/activate


# 进入评测控制台
cd /Users/mynela.miao/Desktop/test_frame/LDCai/agent-skills-eval-main/eval_demo && node server.mjs



# git 绑定
# 1. 进到你的新文件夹
cd /Users/mynela.miao/Desktop/test_frame/all_skill

# 2. 初始化（如果还没 init）
git init -b main

# 3. 把文件加入暂存
git add .

# 4. 本地提交，一定要有这个！不然 push 报错
git commit -m "first commit"

# 5. 绑定远程
git remote add origin git@github.com:你的用户名/新仓库名.git

# 可选校验：看看远程地址对不对
git remote -v

# 6. 推送，-u 绑定上游，之后直接 git push
git push -u origin main