param([Parameter(Mandatory = $true)][string]$OutputPath)
Add-Type -AssemblyName PresentationFramework
[xml]$markup = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" Title="Pi Agent 模型配置" Width="540" Height="480" WindowStartupLocation="CenterScreen" ResizeMode="NoResize" Background="#F6F7FB" FontFamily="Microsoft YaHei UI" Topmost="True">
  <StackPanel Margin="28">
    <TextBlock Text="连接你的模型" FontSize="24" FontWeight="SemiBold" Margin="0,0,0,18"/>
    <TextBlock Text="API Key" Margin="0,0,0,6"/>
    <PasswordBox Name="ApiKey" Height="36" Padding="8" Margin="0,0,0,12"/>
    <TextBlock Text="API 地址（兼容 OpenAI）" Margin="0,0,0,6"/>
    <TextBox Name="Endpoint" Text="https://dashscope.aliyuncs.com/compatible-mode/v1" Height="34" Padding="8" Margin="0,0,0,12"/>
    <TextBlock Text="视觉模型名称" Margin="0,0,0,6"/>
    <TextBox Name="Model" Text="qwen3-vl-plus" Height="34" Padding="8" Margin="0,0,0,12"/>
    <CheckBox Name="NativeOcr" Content="使用百炼原生 OCR（qwen3.5-ocr）" IsChecked="True" Margin="0,0,0,14"/>
    <TextBlock Name="Status" Text="保存到当前项目的本地配置。" Foreground="#586174" TextWrapping="Wrap" Margin="0,0,0,12"/>
    <Button Name="Save" Content="保存并继续验证" Height="40" Background="#183DCE" Foreground="White" BorderThickness="0" FontSize="14"/>
  </StackPanel>
</Window>
'@
$reader = [Xml.XmlNodeReader]::new($markup)
$window = [Windows.Markup.XamlReader]::Load($reader)
$keyControl = $window.FindName('ApiKey')
$endpointControl = $window.FindName('Endpoint')
$modelControl = $window.FindName('Model')
$nativeControl = $window.FindName('NativeOcr')
$statusControl = $window.FindName('Status')
$window.FindName('Save').Add_Click({
  $keyValue = $keyControl.Password.Trim()
  $endpointValue = $endpointControl.Text.Trim().TrimEnd('/')
  $modelValue = $modelControl.Text.Trim()
  $parsed = $null
  if (-not $keyValue -or -not $modelValue -or $keyValue -match '[\r\n]' -or -not [Uri]::TryCreate($endpointValue, [UriKind]::Absolute, [ref]$parsed) -or $parsed.Scheme -ne 'https') {
    $statusControl.Text = '请填写 API Key、HTTPS API 地址和视觉模型名称。'
    return
  }
  $folder = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($OutputPath))
  [IO.Directory]::CreateDirectory($folder) | Out-Null
  $values = [ordered]@{ key = $keyValue; endpoint = $endpointValue; model = $modelValue; nativeOcr = [bool]$nativeControl.IsChecked }
  [IO.File]::WriteAllText($OutputPath, ($values | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
  $keyControl.Clear()
  $window.DialogResult = $true
  $window.Close()
})
$window.Add_ContentRendered({ $keyControl.Focus() | Out-Null; $window.Activate() | Out-Null })
$null = $window.ShowDialog()
