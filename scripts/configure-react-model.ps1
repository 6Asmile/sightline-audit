param([Parameter(Mandatory = $true)][string]$OutputPath)
Add-Type -AssemblyName PresentationFramework
[xml]$markup = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" Title="Pi Agent 模型配置" Width="540" Height="620" WindowStartupLocation="CenterScreen" Background="#F6F7FB" FontFamily="Microsoft YaHei UI" Topmost="True">
  <ScrollViewer VerticalScrollBarVisibility="Auto">
  <StackPanel Margin="28">
    <TextBlock Text="连接你的模型" FontSize="24" FontWeight="SemiBold" Margin="0,0,0,18"/>
    <TextBlock Text="API Key" Margin="0,0,0,6"/>
    <PasswordBox Name="ApiKey" Height="36" Padding="8" Margin="0,0,0,12"/>
    <TextBlock Text="API 基础地址（HTTPS）" Margin="0,0,0,6"/>
    <TextBox Name="Endpoint" Text="https://dashscope.aliyuncs.com/compatible-mode/v1" Height="34" Padding="8" Margin="0,0,0,12"/>
    <TextBlock Text="视觉模型名称" Margin="0,0,0,6"/>
    <TextBox Name="Model" Text="qwen3-vl-plus" Height="34" Padding="8" Margin="0,0,0,12"/>
    <UniformGrid Columns="2" Margin="0,0,0,12">
      <StackPanel Margin="0,0,8,0">
        <TextBlock Text="对话协议" Margin="0,0,0,6"/>
        <ComboBox Name="Protocol" SelectedValuePath="Tag" SelectedIndex="0" Height="34">
          <ComboBoxItem Content="自动识别" Tag="auto"/>
          <ComboBoxItem Content="OpenAI Chat" Tag="openai_chat"/>
          <ComboBoxItem Content="OpenAI Responses" Tag="openai_responses"/>
          <ComboBoxItem Content="Anthropic Messages" Tag="anthropic_messages"/>
        </ComboBox>
      </StackPanel>
      <StackPanel Margin="8,0,0,0">
        <TextBlock Text="OCR 模式" Margin="0,0,0,6"/>
        <ComboBox Name="OcrAdapter" SelectedValuePath="Tag" SelectedIndex="0" Height="34">
          <ComboBoxItem Content="自动选择" Tag="auto"/>
          <ComboBoxItem Content="视觉模型识字" Tag="vision"/>
          <ComboBoxItem Content="百炼原生 OCR" Tag="dashscope_native"/>
          <ComboBoxItem Content="DeepSeek 原生 OCR" Tag="deepseek_native"/>
        </ComboBox>
      </StackPanel>
    </UniformGrid>
    <UniformGrid Columns="2" Margin="0,0,0,14">
      <StackPanel Margin="0,0,8,0">
        <TextBlock Text="规则模型名称（可选）" Margin="0,0,0,6"/>
        <TextBox Name="RuleModel" Height="34" Padding="8"/>
      </StackPanel>
      <StackPanel Margin="8,0,0,0">
        <TextBlock Text="OCR 模型名称（可选）" Margin="0,0,0,6"/>
        <TextBox Name="OcrModel" Height="34" Padding="8"/>
      </StackPanel>
    </UniformGrid>
    <TextBlock Name="Status" Text="保存到当前项目的本地配置。" Foreground="#586174" TextWrapping="Wrap" Margin="0,0,0,12"/>
    <Button Name="Save" Content="保存配置" Height="40" Background="#183DCE" Foreground="White" BorderThickness="0" FontSize="14"/>
  </StackPanel>
  </ScrollViewer>
</Window>
'@
$reader = [Xml.XmlNodeReader]::new($markup)
$window = [Windows.Markup.XamlReader]::Load($reader)
$keyControl = $window.FindName('ApiKey')
$endpointControl = $window.FindName('Endpoint')
$modelControl = $window.FindName('Model')
$protocolControl = $window.FindName('Protocol')
$ocrControl = $window.FindName('OcrAdapter')
$ruleControl = $window.FindName('RuleModel')
$ocrModelControl = $window.FindName('OcrModel')
$statusControl = $window.FindName('Status')
$saved = $null
if ([IO.File]::Exists($OutputPath)) {
  try { $saved = [IO.File]::ReadAllText($OutputPath) | ConvertFrom-Json }
  catch { $statusControl.Text = '现有配置无法读取，请重新填写。' }
}
if ($saved) {
  if ($saved.endpoint) { $endpointControl.Text = $saved.endpoint }
  if ($saved.model) { $modelControl.Text = $saved.model }
  if ($saved.visionModel) { $modelControl.Text = $saved.visionModel }
  if ($saved.key) { $keyControl.Password = $saved.key }
  if ($saved.ruleModel) { $ruleControl.Text = $saved.ruleModel }
  if ($saved.ocrModel) { $ocrModelControl.Text = $saved.ocrModel }
  if ($saved.protocol -in $protocolControl.Items.Tag) { $protocolControl.SelectedValue = $saved.protocol }
  if ($saved.ocrAdapter -in $ocrControl.Items.Tag) { $ocrControl.SelectedValue = $saved.ocrAdapter }
  elseif ($saved.nativeOcr -eq $false) { $ocrControl.SelectedValue = 'vision' }
}
$window.FindName('Save').Add_Click({
  $keyValue = $keyControl.Password.Trim()
  $endpointValue = $endpointControl.Text.Trim().TrimEnd('/')
  $modelValue = $modelControl.Text.Trim()
  $parsed = $null
  if (-not $keyValue -or -not $modelValue -or $keyValue -match '[\r\n]' -or -not [Uri]::TryCreate($endpointValue, [UriKind]::Absolute, [ref]$parsed) -or $parsed.Scheme -ne 'https') {
    $statusControl.Text = '请填写 API Key、HTTPS API 地址和视觉模型名称。'
    return
  }
  $values = [ordered]@{ key = $keyValue; endpoint = $endpointValue; model = $modelValue; ocrAdapter = $ocrControl.SelectedValue }
  if ($protocolControl.SelectedValue -ne 'auto') { $values.protocol = $protocolControl.SelectedValue }
  if ($ruleControl.Text.Trim()) { $values.ruleModel = $ruleControl.Text.Trim() }
  if ($ocrModelControl.Text.Trim()) { $values.ocrModel = $ocrModelControl.Text.Trim() }
  if ($saved.provider -and $endpointValue -eq $saved.endpoint) { $values.provider = $saved.provider }
  if ($saved.maxTokensField) { $values.maxTokensField = $saved.maxTokensField }
  try {
    $folder = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($OutputPath))
    [IO.Directory]::CreateDirectory($folder) | Out-Null
    [IO.File]::WriteAllText($OutputPath, ($values | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
  } catch {
    $statusControl.Text = '无法保存本地配置，请检查文件所在目录。'
    return
  }
  $keyControl.Clear()
  $window.DialogResult = $true
  $window.Close()
})
$window.Add_ContentRendered({ $keyControl.Focus() | Out-Null; $window.Activate() | Out-Null })
$null = $window.ShowDialog()
